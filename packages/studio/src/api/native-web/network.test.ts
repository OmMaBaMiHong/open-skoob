import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const networkMocks = vi.hoisted(() => ({
  dnsLookup: vi.fn(),
  httpRequest: vi.fn(),
  httpsRequest: vi.fn(),
  tlsConnect: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({ lookup: networkMocks.dnsLookup }));
vi.mock("node:http", () => ({ request: networkMocks.httpRequest }));
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  return { ...actual, request: networkMocks.httpsRequest };
});
vi.mock("node:tls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:tls")>();
  return { ...actual, connect: networkMocks.tlsConnect };
});

type FixtureResponse = {
  status?: number;
  headers?: Record<string, string>;
  body?: Buffer | string;
  neverEnd?: boolean;
  sourceError?: boolean;
};

type RequestOptions = {
  hostname: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  agent?: false | { createConnection?: (options: object, callback: (error: Error | null, socket?: unknown) => void) => unknown };
  lookup?: (hostname: string, options: object, callback: (...args: any[]) => void) => void;
};

let requestOptions: RequestOptions[];
let requestBodies: Array<Buffer | string | undefined>;
let answers: Record<string, Array<{ address: string; family: number }>>;
let responses: FixtureResponse[];
let proxyDnsFixture: ((hostname: string, type: string) => FixtureResponse) | undefined;
let receivedResponses: number;

function installNetworkFixture(
  dnsAnswers: Record<string, Array<{ address: string; family: number }>>,
  fixtures: FixtureResponse[],
  dnsFixture?: (hostname: string, type: string) => FixtureResponse,
) {
  answers = dnsAnswers;
  responses = fixtures;
  requestOptions = [];
  requestBodies = [];
  receivedResponses = 0;
  proxyDnsFixture = dnsFixture;
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
    vi.stubEnv(name, "");
  }

  networkMocks.dnsLookup.mockImplementation(async (hostname: string) => {
    const result = answers[hostname];
    if (!result) throw new Error("fixture DNS miss");
    return result;
  });
  networkMocks.tlsConnect.mockImplementation(() => {
    const socket = new PassThrough();
    queueMicrotask(() => socket.emit("secureConnect"));
    return socket;
  });

  const createRequest = (options: RequestOptions) => {
    requestOptions.push(options);
    const request = new EventEmitter() as EventEmitter & {
      destroyed: boolean;
      end: (body?: Buffer | string) => void;
      destroy: (error?: Error) => typeof request;
    };
    request.destroyed = false;
    let responseStream: PassThrough | undefined;
    let completed = false;

    request.destroy = (error?: Error) => {
      if (request.destroyed) return request;
      request.destroyed = true;
      if (responseStream && !responseStream.destroyed) responseStream.destroy(error);
      if (!completed && error) queueMicrotask(() => request.emit("error", error));
      return request;
    };

    request.end = (body?: Buffer | string) => {
      requestBodies.push(body);
      const deliverResponse = () => {
        if (request.destroyed) return;
        if (options.method === "CONNECT") {
          responseStream = new PassThrough();
          Object.assign(responseStream, { statusCode: 200, headers: {} });
          completed = true;
          request.emit("connect", responseStream, new PassThrough(), Buffer.alloc(0));
          return;
        }
        let fixture: FixtureResponse;
        if (options.hostname === "cloudflare-dns.com") {
          const queryUrl = new URL(options.path, "https://cloudflare-dns.com");
            const queryHostname = queryUrl.searchParams.get("name") ?? "";
            const queryType = queryUrl.searchParams.get("type") ?? "";
            if (proxyDnsFixture) {
              fixture = proxyDnsFixture(queryHostname, queryType);
            } else {
              const family = queryType === "A" ? 4 : 6;
              const recordType = queryType === "A" ? 1 : 28;
              const records = (answers[queryHostname] ?? [])
                .filter((answer) => answer.family === family)
                .map((answer) => ({ type: recordType, data: answer.address }));
              fixture = { body: JSON.stringify({ Status: 0, Answer: records }) };
            }
        } else {
          fixture = responses.shift() ?? {};
        }
        responseStream = new PassThrough();
        Object.assign(responseStream, {
          statusCode: fixture.status ?? 200,
          headers: fixture.headers ?? {},
        });
        completed = true;
        receivedResponses += 1;
        request.emit("response", responseStream);
        if (!fixture.neverEnd) {
          if (fixture.sourceError) {
            responseStream.write(fixture.body ?? Buffer.alloc(0));
            queueMicrotask(() => responseStream?.destroy(new Error("fixture source failure")));
          } else {
            responseStream.end(fixture.body ?? Buffer.alloc(0));
          }
        }
      };

      if (options.agent && options.agent !== false && options.agent.createConnection) {
        options.agent.createConnection(options, (error) => {
          if (request.destroyed) return;
          if (error) {
            request.emit("error", error);
            return;
          }
          queueMicrotask(deliverResponse);
        });
        return;
      }

      if (!options.lookup) {
        queueMicrotask(deliverResponse);
        return;
      }
      queueMicrotask(() => {
        options.lookup?.(options.hostname, {}, (error) => {
          if (request.destroyed) return;
          if (error) {
            request.emit("error", error);
            return;
          }
          deliverResponse();
        });
      });
    };

    return request;
  };

  networkMocks.httpRequest.mockImplementation(createRequest);
  networkMocks.httpsRequest.mockImplementation(createRequest);
}

describe("native web network transport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://240.0.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
  ])("rejects private or special IP literal %s before opening a request", async (url) => {
    installNetworkFixture({}, []);
    const { fetchNativeWeb } = await import("./network.js");

    await expect(fetchNativeWeb({ url }, new AbortController().signal)).rejects.toThrow();
    expect(networkMocks.httpRequest).not.toHaveBeenCalled();
    expect(networkMocks.httpsRequest).not.toHaveBeenCalled();
  });

  it("permits a public DNS answer and returns response bytes as base64", async () => {
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ body: Buffer.from("hello") }],
    );
    const { fetchNativeWeb } = await import("./network.js");

    const result = await fetchNativeWeb(
      { url: "https://public.example/data", method: "POST", body: Buffer.from("request").toString("base64") },
      new AbortController().signal,
    );

    expect(result.body).toBe(Buffer.from("hello").toString("base64"));
    expect(requestBodies[0]).toEqual(Buffer.from("request"));
    expect(requestOptions[0].hostname).toBe("public.example");
    expect(requestOptions[0].lookup).toBeTypeOf("function");
  });

  it.each([
    [[{ address: "10.2.3.4", family: 4 }]],
    [[{ address: "8.8.8.8", family: 4 }, { address: "::ffff:127.0.0.1", family: 6 }]],
  ])("rejects DNS answers containing private or mapped addresses: %j", async (dnsAnswers) => {
    installNetworkFixture({ "mixed.example": dnsAnswers }, [{ body: "must not be returned" }]);
    const { fetchNativeWeb } = await import("./network.js");

    await expect(
      fetchNativeWeb({ url: "https://mixed.example/" }, new AbortController().signal),
    ).rejects.toThrow();
    expect(responses).toHaveLength(1);
  });

  it("rejects a redirect to a private address before opening the next request", async () => {
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ status: 302, headers: { location: "http://127.0.0.1/private" } }],
    );
    const { fetchNativeWeb } = await import("./network.js");

    await expect(
      fetchNativeWeb({ url: "https://public.example/start" }, new AbortController().signal),
    ).rejects.toThrow();
    expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(1);
    expect(networkMocks.httpRequest).not.toHaveBeenCalled();
  });

  it("validates the initial URL and all DNS answers before worker startup", async () => {
    installNetworkFixture(
      { "mixed.example": [{ address: "8.8.8.8", family: 4 }, { address: "192.168.1.5", family: 4 }] },
      [],
    );
    const { validateNativeWebUrl } = await import("./network.js");

    await expect(validateNativeWebUrl("https://mixed.example/page")).rejects.toThrow();
    expect(networkMocks.httpRequest).not.toHaveBeenCalled();
    expect(networkMocks.httpsRequest).not.toHaveBeenCalled();
  });

  it("pins HTTP proxy requests to a validated public address", async () => {
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ body: "through proxy" }],
    );
    vi.stubEnv("http_proxy", "http://127.0.0.1:7897");
    vi.stubEnv("no_proxy", "localhost,127.0.0.1,::1");
    const { fetchNativeWeb } = await import("./network.js");

    await fetchNativeWeb({ url: "http://public.example/page" }, new AbortController().signal);

    const proxyRequest = networkMocks.httpRequest.mock.calls.at(-1)![0];
    expect(proxyRequest.hostname).toBe("127.0.0.1");
    expect(proxyRequest.path).toBe("http://8.8.8.8:80/page");
    expect(proxyRequest.headers.host).toBe("public.example");
  });

  it("blocks private DNS answers before connecting to a configured proxy", async () => {
    installNetworkFixture(
      { "private.example": [{ address: "192.168.1.8", family: 4 }] },
      [],
    );
    vi.stubEnv("http_proxy", "http://127.0.0.1:7897");
    const { fetchNativeWeb } = await import("./network.js");

    await expect(
      fetchNativeWeb({ url: "http://private.example/" }, new AbortController().signal),
    ).rejects.toThrow();
    expect(networkMocks.httpRequest).toHaveBeenCalledTimes(2);
    expect(networkMocks.httpRequest.mock.calls.every(([options]) => options.path === "1.1.1.1:443")).toBe(true);
  });

  it("uses a pinned CONNECT target and keeps proxy credentials out of HTTPS request headers", async () => {
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ body: "tunneled" }],
    );
    vi.stubEnv("https_proxy", "http://proxy-user:proxy-secret@127.0.0.1:7897");
    const { fetchNativeWeb } = await import("./network.js");

    await fetchNativeWeb(
      { url: "https://public.example/page", headers: { Authorization: "Bearer origin-secret" } },
      new AbortController().signal,
    );

    const tunnelRequest = networkMocks.httpRequest.mock.calls.find(([options]) => options.path === "8.8.8.8:443")![0];
    const targetRequest = networkMocks.httpsRequest.mock.calls.find(([options]) => options.hostname === "public.example")![0];
    expect(tunnelRequest.path).toBe("8.8.8.8:443");
    expect(tunnelRequest.headers["proxy-authorization"]).toBe(`Basic ${Buffer.from("proxy-user:proxy-secret").toString("base64")}`);
    expect(targetRequest.hostname).toBe("public.example");
    expect(targetRequest.headers).not.toHaveProperty("proxy-authorization");
    expect(networkMocks.tlsConnect.mock.calls.find(([options]) => options.servername === "public.example")![0].servername)
      .toBe("public.example");
  });

  it.each(["http://127.0.0.1/", "http://localhost/"]) (
    "blocks %s before making a proxied DNS query",
    async (url) => {
      installNetworkFixture({}, []);
      vi.stubEnv("http_proxy", "http://127.0.0.1:7897");
      const { validateNativeWebUrl } = await import("./network.js");

      await expect(validateNativeWebUrl(url)).rejects.toThrow();
      expect(networkMocks.httpRequest).not.toHaveBeenCalled();
      expect(networkMocks.httpsRequest).not.toHaveBeenCalled();
    },
  );

  it("fails closed when proxied DNS returns malformed or missing answers", async () => {
    const { validateNativeWebUrl } = await import("./network.js");

    installNetworkFixture(
      {},
      [],
      () => ({ body: "not-json" }),
    );
    vi.stubEnv("https_proxy", "http://127.0.0.1:7897");
    await expect(validateNativeWebUrl("https://missing.example/")).rejects.toThrow();

    installNetworkFixture(
      {},
      [],
      () => ({ body: JSON.stringify({ Status: 0, Answer: [] }) }),
    );
    vi.stubEnv("https_proxy", "http://127.0.0.1:7897");
    await expect(validateNativeWebUrl("https://missing.example/")).rejects.toThrow();
    expect(networkMocks.httpsRequest.mock.calls.every(([options]) => options.hostname === "cloudflare-dns.com")).toBe(true);
  });

  it("honors no_proxy for matching hosts and fails on unsupported proxy schemes", async () => {
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ body: "direct" }],
    );
    vi.stubEnv("https_proxy", "socks5://127.0.0.1:1080");
    vi.stubEnv("no_proxy", "public.example");
    const { fetchNativeWeb } = await import("./network.js");

    await fetchNativeWeb({ url: "https://public.example/page" }, new AbortController().signal);
    expect(networkMocks.httpsRequest.mock.calls[0]![0].agent).toBe(false);

    vi.stubEnv("no_proxy", "");
    await expect(
      fetchNativeWeb({ url: "https://public.example/page" }, new AbortController().signal),
    ).rejects.toThrow(/Unsupported proxy protocol/);
  });

  it("cancels a proxied HTTPS response", async () => {
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ neverEnd: true }],
    );
    vi.stubEnv("https_proxy", "http://127.0.0.1:7897");
    const { fetchNativeWeb } = await import("./network.js");
    const controller = new AbortController();
    const pending = fetchNativeWeb({ url: "https://public.example/slow" }, controller.signal);
    await vi.waitFor(() => expect(responses).toHaveLength(0));
    controller.abort();

    await expect(pending).rejects.toThrow();
  });

  it("strips credentials across origins and clears a POST body after a 302", async () => {
    installNetworkFixture(
      {
        "first.example": [{ address: "8.8.8.8", family: 4 }],
        "second.example": [{ address: "1.1.1.1", family: 4 }],
      },
      [
        { status: 302, headers: { location: "https://second.example/next" } },
        { body: "ok" },
      ],
    );
    const { fetchNativeWeb } = await import("./network.js");

    await fetchNativeWeb(
      {
        url: "https://first.example/start",
        method: "POST",
        headers: {
          Authorization: "Bearer secret",
          Cookie: "session=secret",
          "X-Api-Key": "custom-secret",
          "Content-Type": "text/plain",
        },
        body: Buffer.from("payload").toString("base64"),
      },
      new AbortController().signal,
    );

    expect(requestOptions[1].method).toBe("GET");
    expect(requestOptions[1].headers).not.toHaveProperty("authorization");
    expect(requestOptions[1].headers).not.toHaveProperty("cookie");
    expect(requestOptions[1].headers).not.toHaveProperty("x-api-key");
    expect(requestOptions[1].headers).not.toHaveProperty("content-type");
    expect(requestBodies[1]).toBeUndefined();
  });

  it("stops an in-flight response when the caller aborts", async () => {
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ neverEnd: true }],
    );
    const { fetchNativeWeb } = await import("./network.js");
    const controller = new AbortController();
    const pending = fetchNativeWeb({ url: "https://public.example/slow" }, controller.signal);
    await vi.waitFor(() => expect(receivedResponses).toBe(1));
    controller.abort();

    await expect(pending).rejects.toThrow();
  });

  it("rejects request bodies above 1 MiB before opening a connection", async () => {
    installNetworkFixture({}, []);
    const { fetchNativeWeb } = await import("./network.js");
    const body = Buffer.alloc(1024 * 1024 + 1).toString("base64");

    await expect(fetchNativeWeb({ url: "https://public.example/", body }, new AbortController().signal))
      .rejects.toThrow(/exceeds 1 MiB/);
    expect(networkMocks.httpRequest).not.toHaveBeenCalled();
    expect(networkMocks.httpsRequest).not.toHaveBeenCalled();
  });

  it("decompresses supported response encodings before returning base64 bytes", async () => {
    const plain = Buffer.from("response body");
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ headers: { "content-encoding": "gzip" }, body: gzipSync(plain) }],
    );
    const { fetchNativeWeb } = await import("./network.js");

    const result = await fetchNativeWeb({ url: "https://public.example/compressed" }, new AbortController().signal);

    expect(Buffer.from(result.body, "base64")).toEqual(plain);
    expect(result.headers).not.toHaveProperty("content-encoding");
  });

  it("preserves separate Set-Cookie values including Expires commas", async () => {
    const cookies = [
      "session=abc; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Secure; HttpOnly",
      "challenge=xyz; Path=/; SameSite=None",
    ];
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ headers: { "set-cookie": cookies } }],
    );
    const { fetchNativeWeb } = await import("./network.js");

    const result = await fetchNativeWeb({ url: "https://public.example/login" }, new AbortController().signal);

    expect(result.cookies).toEqual(cookies);
    expect(result.headers).not.toHaveProperty("set-cookie");
  });

  it("limits decompressed response bodies to 50 MiB", async () => {
    const compressed = gzipSync(Buffer.alloc(50 * 1024 * 1024 + 1, 97));
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ headers: { "content-encoding": "gzip" }, body: compressed }],
    );
    const { fetchNativeWeb } = await import("./network.js");

    await expect(fetchNativeWeb({ url: "https://public.example/large" }, new AbortController().signal))
      .rejects.toThrow(/exceeds 50 MiB/);
  });

  it("propagates compressed source errors and rejects the response", async () => {
    installNetworkFixture(
      { "public.example": [{ address: "8.8.8.8", family: 4 }] },
      [{ headers: { "content-encoding": "gzip" }, body: gzipSync(Buffer.from("partial")), sourceError: true }],
    );
    const { fetchNativeWeb } = await import("./network.js");

    await expect(fetchNativeWeb({ url: "https://public.example/broken" }, new AbortController().signal))
      .rejects.toThrow(/Network request failed/);
  });

  it("rejects credentialed URLs and unsupported protocols without exposing credentials", async () => {
    installNetworkFixture({}, []);
    const { fetchNativeWeb } = await import("./network.js");
    const signal = new AbortController().signal;

    await expect(fetchNativeWeb({ url: "https://user:secret@public.example/path" }, signal)).rejects.toThrow();
    await expect(fetchNativeWeb({ url: "file:///etc/passwd" }, signal)).rejects.toThrow();
    expect(networkMocks.httpsRequest).not.toHaveBeenCalled();
  });
});
