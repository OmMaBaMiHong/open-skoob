import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { isIP } from "node:net";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { RequestOptions as HttpsRequestOptions } from "node:https";
import { connect as tlsConnect } from "node:tls";
import type { Duplex, Readable, Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 50 * 1024 * 1024;
const MAX_DOH_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

const blockedIpv4Ranges: Array<[number, number]> = [
  [ipv4Number("0.0.0.0"), 8],
  [ipv4Number("10.0.0.0"), 8],
  [ipv4Number("100.64.0.0"), 10],
  [ipv4Number("127.0.0.0"), 8],
  [ipv4Number("169.254.0.0"), 16],
  [ipv4Number("172.16.0.0"), 12],
  [ipv4Number("192.0.0.0"), 24],
  [ipv4Number("192.0.2.0"), 24],
  [ipv4Number("192.88.99.0"), 24],
  [ipv4Number("192.168.0.0"), 16],
  [ipv4Number("198.18.0.0"), 15],
  [ipv4Number("198.51.100.0"), 24],
  [ipv4Number("203.0.113.0"), 24],
  [ipv4Number("224.0.0.0"), 4],
  [ipv4Number("240.0.0.0"), 4],
];

class NativeWebError extends Error {}

type NativeWebInput = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};

type NativeWebResponse = {
  url: string;
  status: number;
  headers: Record<string, string>;
  cookies?: string[];
  body: string;
};

type Deadline = {
  signal: AbortSignal;
  timedOut: () => boolean;
  close: () => void;
};

type ProxyConfig = {
  url: URL;
  authorization?: string;
};

function ipv4Number(address: string): number {
  return address.split(".").reduce((value, part) => ((value << 8) | Number(part)) >>> 0, 0);
}

function ipv6Number(address: string): bigint {
  const lower = address.toLowerCase();
  if (lower.includes("%")) throw new NativeWebError("Network address is not allowed");
  const halves = lower.split("::");
  if (halves.length > 2) throw new NativeWebError("Network address is not allowed");

  const toWords = (part: string): number[] => {
    if (!part) return [];
    const tokens = part.split(":");
    const words: number[] = [];
    for (const token of tokens) {
      if (token.includes(".")) {
        const family = isIP(token);
        if (family !== 4 || token !== tokens[tokens.length - 1]) {
          throw new NativeWebError("Network address is not allowed");
        }
        const ipv4 = ipv4Number(token);
        words.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) throw new NativeWebError("Network address is not allowed");
        words.push(Number.parseInt(token, 16));
      }
    }
    return words;
  };

  const left = toWords(halves[0] ?? "");
  const right = toWords(halves[1] ?? "");
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    throw new NativeWebError("Network address is not allowed");
  }
  const words = [...left, ...Array.from({ length: missing }, () => 0), ...right];
  if (words.length !== 8) throw new NativeWebError("Network address is not allowed");
  return words.reduce((value, word) => (value << 16n) | BigInt(word), 0n);
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4Number(address);
    return !blockedIpv4Ranges.some(([network, prefix]) => {
      const mask = prefix === 0 ? 0 : (0xffff_ffff << (32 - prefix)) >>> 0;
      return ((value & mask) >>> 0) === network;
    });
  }
  if (family !== 6) return false;

  const value = ipv6Number(address);
  // Only global unicast space is allowed. This also excludes mapped, compatible,
  // loopback, unspecified, ULA, link-local, multicast, and NAT64 addresses.
  if ((value >> 125n) !== 1n) return false;
  const firstWord = Number((value >> 112n) & 0xffffn);
  const secondWord = Number((value >> 96n) & 0xffffn);
  if (firstWord === 0x2001 && secondWord <= 0x01ff) return false;
  if (firstWord === 0x2002) return false;
  if (firstWord === 0x2001 && secondWord === 0x0db8) return false;
  if (firstWord === 0x3fff && secondWord <= 0x0fff) return false;
  return true;
}

function createDeadline(upstreamSignal: AbortSignal): Deadline {
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort();

  if (upstreamSignal.aborted) controller.abort();
  else upstreamSignal.addEventListener("abort", abortFromCaller, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    close: () => {
      clearTimeout(timer);
      upstreamSignal.removeEventListener("abort", abortFromCaller);
    },
  };
}

function checkAborted(deadline: Deadline): void {
  if (!deadline.signal.aborted) return;
  throw new NativeWebError(deadline.timedOut() ? "Request timed out" : "Request cancelled");
}

function parseTarget(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new NativeWebError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new NativeWebError("Only HTTP and HTTPS URLs are supported");
  }
  if (url.username || url.password) throw new NativeWebError("Credentialed URLs are not allowed");
  url.hash = "";

  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const normalizedHostname = hostname.toLowerCase().replace(/\.$/, "");
  if (
    !isIP(hostname)
    && (normalizedHostname === "localhost"
      || normalizedHostname.endsWith(".localhost")
      || normalizedHostname.endsWith(".local")
      || normalizedHostname.endsWith(".internal"))
  ) {
    throw new NativeWebError("Network address is not allowed");
  }
  if (!hostname || (isIP(hostname) && !isPublicAddress(hostname))) {
    throw new NativeWebError("Network address is not allowed");
  }
  return url;
}

function decodeBody(body: string | undefined): Buffer | undefined {
  if (body === undefined) return undefined;
  if (body.length > Math.ceil(MAX_REQUEST_BYTES / 3) * 4) {
    throw new NativeWebError("Request body exceeds 1 MiB");
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body)) {
    throw new NativeWebError("Request body must be base64");
  }
  const bytes = Buffer.from(body, "base64");
  if (bytes.length > MAX_REQUEST_BYTES) throw new NativeWebError("Request body exceeds 1 MiB");
  if (bytes.toString("base64") !== body) throw new NativeWebError("Request body must be base64");
  return bytes;
}

const managedRequestHeaders = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "expect",
  "host",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function requestHeaders(input: Record<string, string> | undefined, body: Buffer | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input ?? {})) {
    const lowerName = name.toLowerCase();
    if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(lowerName) || /[\r\n]/.test(value)) {
      throw new NativeWebError("Invalid request headers");
    }
    if (managedRequestHeaders.has(lowerName)) continue;
    headers[lowerName] = value;
  }
  headers["accept-encoding"] = "gzip, deflate, br";
  if (body !== undefined) headers["content-length"] = String(body.length);
  return headers;
}

function lookupWithAbort(hostname: string, deadline: Deadline): Promise<Array<{ address: string; family: number }>> {
  return new Promise((resolve, reject) => {
    const cleanup = () => deadline.signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(new Error("Request cancelled"));
    };
    if (deadline.signal.aborted) {
      reject(new Error("Request cancelled"));
      return;
    }
    deadline.signal.addEventListener("abort", onAbort, { once: true });
    void dnsLookup(hostname, { all: true, verbatim: true }).then(
      (addresses) => {
        cleanup();
        resolve(addresses);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

async function resolvePublicAddresses(
  hostname: string,
  deadline: Deadline,
): Promise<Array<{ address: string; family: number }>> {
  const addresses = await lookupWithAbort(hostname, deadline);
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new NativeWebError("Network address is not allowed");
  }
  return addresses.map(({ address, family }) => ({ address, family }));
}

async function resolveTargetAddress(
  url: URL,
  deadline: Deadline,
  proxy?: ProxyConfig,
): Promise<Array<{ address: string; family: number }>> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  if (family) return [{ address: hostname, family }];
  if (proxy) return resolveProxyAddresses(hostname, proxy, deadline);
  return resolvePublicAddresses(hostname, deadline);
}

function clearBodyHeaders(headers: Record<string, string>): void {
  delete headers["content-encoding"];
  delete headers["content-length"];
  delete headers["content-type"];
}

function formatAddress(address: string): string {
  return isIP(address) === 6 ? `[${address}]` : address;
}

function noProxyMatches(url: URL, value: string): boolean {
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  const targetPort = url.port || (url.protocol === "https:" ? "443" : "80");
  return value.split(",").some((rawRule) => {
    let rule = rawRule.trim().toLowerCase();
    if (!rule) return false;
    if (rule === "*") return true;

    let ruleHost = rule;
    let rulePort: string | undefined;
    if (rule.startsWith("[")) {
      const close = rule.indexOf("]");
      if (close < 0) return false;
      ruleHost = rule.slice(1, close);
      const rest = rule.slice(close + 1);
      if (rest.startsWith(":")) rulePort = rest.slice(1);
      else if (rest) return false;
    } else if (isIP(rule) === 0 && (rule.match(/:/g)?.length ?? 0) === 1) {
      const colon = rule.lastIndexOf(":");
      const possiblePort = rule.slice(colon + 1);
      if (/^\d+$/.test(possiblePort)) {
        ruleHost = rule.slice(0, colon);
        rulePort = possiblePort;
      }
    }
    if (rulePort && rulePort !== targetPort) return false;
    ruleHost = ruleHost.replace(/^\./, "").replace(/\.$/, "");
    if (isIP(ruleHost)) return hostname === ruleHost;
    return hostname === ruleHost || hostname.endsWith(`.${ruleHost}`);
  });
}

function resolveProxy(url: URL): ProxyConfig | undefined {
  if (noProxyMatches(url, process.env.no_proxy || process.env.NO_PROXY || "")) return undefined;
  const configured = url.protocol === "https:"
    ? process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY
    : process.env.http_proxy || process.env.HTTP_PROXY || process.env.https_proxy || process.env.HTTPS_PROXY;
  if (!configured?.trim()) return undefined;

  let proxyUrl: URL;
  let authorization: string | undefined;
  try {
    proxyUrl = new URL(configured.trim());
    if (proxyUrl.protocol !== "http:" && proxyUrl.protocol !== "https:") {
      throw new NativeWebError("Unsupported proxy protocol");
    }
    if (proxyUrl.username || proxyUrl.password) {
      const username = decodeURIComponent(proxyUrl.username);
      const password = decodeURIComponent(proxyUrl.password);
      authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
      proxyUrl.username = "";
      proxyUrl.password = "";
    }
    if (proxyUrl.pathname !== "/" || proxyUrl.search || proxyUrl.hash) {
      throw new NativeWebError("Invalid proxy configuration");
    }
  } catch (error) {
    if (error instanceof NativeWebError) throw error;
    throw new NativeWebError("Invalid proxy configuration");
  }
  return { url: proxyUrl, authorization };
}

class PinnedHttpsProxyAgent extends HttpsAgent {
  constructor(
    private readonly proxy: ProxyConfig,
    private readonly targetAddress: string,
    private readonly targetHostname: string,
    private readonly targetPort: number,
    private readonly deadline: Deadline,
  ) {
    super({ keepAlive: false, maxSockets: 1 });
  }

  override createConnection(
    _options: HttpsRequestOptions,
    callback?: (error: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const targetAuthority = `${formatAddress(this.targetAddress)}:${this.targetPort}`;
    const proxyHostname = this.proxy.url.hostname.replace(/^\[|\]$/g, "");
    const connectOptions: RequestOptions = {
      protocol: this.proxy.url.protocol,
      hostname: proxyHostname,
      port: this.proxy.url.port || undefined,
      method: "CONNECT",
      path: targetAuthority,
      headers: {
        host: targetAuthority,
        ...(this.proxy.authorization ? { "proxy-authorization": this.proxy.authorization } : {}),
      },
      agent: false,
    };
    const connectRequest = this.proxy.url.protocol === "https:"
      ? httpsRequest({
          ...connectOptions,
          servername: isIP(proxyHostname) ? undefined : proxyHostname,
        } as HttpsRequestOptions)
      : httpRequest(connectOptions);
    let settled = false;
    let secureSocket: Duplex | undefined;
    const onAbort = () => {
      connectRequest.destroy(new Error("Request cancelled"));
      secureSocket?.destroy(new Error("Request cancelled"));
      report(new Error(this.deadline.timedOut() ? "Request timed out" : "Request cancelled"));
    };
    const cleanup = () => this.deadline.signal.removeEventListener("abort", onAbort);
    const report = (error: Error | null, stream?: Duplex) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (callback) callback(error, stream as Duplex);
      else stream?.destroy();
    };

    this.deadline.signal.addEventListener("abort", onAbort, { once: true });
    if (this.deadline.signal.aborted) {
      onAbort();
      return undefined;
    }
    connectRequest.once("error", (error) => report(error));
    connectRequest.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        report(new Error("Proxy tunnel failed"));
        return;
      }
      if (head.length) socket.unshift(head);
      secureSocket = tlsConnect({
        socket,
        host: this.targetHostname,
        servername: isIP(this.targetHostname) ? undefined : this.targetHostname,
        rejectUnauthorized: true,
        ALPNProtocols: ["http/1.1"],
      });
      secureSocket.once("secureConnect", () => report(null, secureSocket));
      secureSocket.once("error", (error) => report(error));
    });
    connectRequest.end();
    return undefined;
  }
}

function createValidatedLookup(deadline: Deadline): NonNullable<RequestOptions["lookup"]> {
  return ((hostname: string, options: { all?: boolean } | ((...args: any[]) => void), callback?: (...args: any[]) => void) => {
    const lookupOptions = typeof options === "function" ? {} : options;
    const done = typeof options === "function" ? options : callback;
    if (!done) return;
    if (deadline.signal.aborted) {
      done(new Error("Request cancelled"));
      return;
    }
    void resolvePublicAddresses(hostname, deadline).then(
      (addresses) => {
        if (lookupOptions.all) done(null, addresses);
        else done(null, addresses[0]!.address, addresses[0]!.family);
      },
      () => done(new Error(
        deadline.signal.aborted
          ? deadline.timedOut() ? "Request timed out" : "Request cancelled"
          : "Host could not be resolved",
      )),
    );
  }) as NonNullable<RequestOptions["lookup"]>;
}

type RequestHandle = {
  response: IncomingMessage;
  close: () => void;
  destroy: () => void;
};

function openResponse(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  deadline: Deadline,
): Promise<RequestHandle> {
  checkAborted(deadline);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const requestOptions: RequestOptions = {
    protocol: url.protocol,
    hostname,
    port: url.port || undefined,
    path: `${url.pathname}${url.search}`,
    method,
    headers,
    agent: false,
    lookup: createValidatedLookup(deadline),
  };
  const request = url.protocol === "https:"
    ? httpsRequest({ ...requestOptions, servername: isIP(hostname) ? undefined : hostname } as HttpsRequestOptions)
    : httpRequest(requestOptions);

  return waitForResponse(request, body, deadline);
}

function waitForResponse(
  request: ClientRequest,
  body: Buffer | undefined,
  deadline: Deadline,
  afterClose: () => void = () => {},
): Promise<RequestHandle> {

  return new Promise((resolve, reject) => {
    let settled = false;
    let cleaned = false;
    let response: IncomingMessage | undefined;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      deadline.signal.removeEventListener("abort", abortRequest);
      afterClose();
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      request.destroy();
      reject(error);
    };
    const abortRequest = () => {
      const error = new Error("Request cancelled");
      cleanup();
      request.destroy(error);
      response?.destroy(error);
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    deadline.signal.addEventListener("abort", abortRequest, { once: true });
    request.on("error", (error) => fail(error));
    request.once("response", (incoming) => {
      response = incoming;
      if (deadline.signal.aborted) {
        abortRequest();
        return;
      }
      settled = true;
      resolve({
        response: incoming,
        close: cleanup,
        destroy: () => {
          cleanup();
          if (!request.destroyed) request.destroy();
          incoming.destroy();
        },
      });
    });
    request.end(body);
  });
}

function openProxiedHttpResponse(
  url: URL,
  proxy: ProxyConfig,
  targetAddress: string,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  deadline: Deadline,
): Promise<RequestHandle> {
  checkAborted(deadline);
  const targetPort = url.port || "80";
  const targetAuthority = `${formatAddress(targetAddress)}:${targetPort}`;
  const originHostname = url.hostname.replace(/^\[|\]$/g, "");
  const originAuthority = `${formatAddress(originHostname)}${url.port ? `:${url.port}` : ""}`;
  const requestHeaders = {
    ...headers,
    host: originAuthority,
    ...(proxy.authorization ? { "proxy-authorization": proxy.authorization } : {}),
  };
  const requestOptions: RequestOptions = {
    protocol: proxy.url.protocol,
    hostname: proxy.url.hostname.replace(/^\[|\]$/g, ""),
    port: proxy.url.port || undefined,
    path: `http://${targetAuthority}${url.pathname}${url.search}`,
    method,
    headers: requestHeaders,
    agent: false,
  };
  const request = proxy.url.protocol === "https:"
    ? httpsRequest({
        ...requestOptions,
        servername: isIP(requestOptions.hostname ?? "") ? undefined : requestOptions.hostname,
      } as HttpsRequestOptions)
    : httpRequest(requestOptions);
  return waitForResponse(request, body, deadline);
}

function openProxiedHttpsResponse(
  url: URL,
  proxy: ProxyConfig,
  targetAddress: string,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  deadline: Deadline,
): Promise<RequestHandle> {
  checkAborted(deadline);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const targetPort = Number(url.port || "443");
  const agent = new PinnedHttpsProxyAgent(proxy, targetAddress, hostname, targetPort, deadline);
  const requestOptions: HttpsRequestOptions = {
    protocol: url.protocol,
    hostname,
    port: url.port || undefined,
    path: `${url.pathname}${url.search}`,
    method,
    headers,
    servername: isIP(hostname) ? undefined : hostname,
    agent,
  };
  const request = httpsRequest(requestOptions);
  return waitForResponse(request, body, deadline, () => agent.destroy());
}

async function resolveProxyAddresses(
  hostname: string,
  proxy: ProxyConfig,
  deadline: Deadline,
): Promise<Array<{ address: string; family: number }>> {
  const addresses: Array<{ address: string; family: number }> = [];
  for (const query of [{ type: "A", recordType: 1, family: 4 }, { type: "AAAA", recordType: 28, family: 6 }]) {
    checkAborted(deadline);
    const queryUrl = new URL("https://cloudflare-dns.com/dns-query");
    queryUrl.searchParams.set("name", hostname);
    queryUrl.searchParams.set("type", query.type);
    const handle = await openProxiedHttpsResponse(
      queryUrl,
      proxy,
      "1.1.1.1",
      "GET",
      { accept: "application/dns-json" },
      undefined,
      deadline,
    );
    let body: Buffer;
    try {
      if (handle.response.statusCode !== 200) throw new NativeWebError("Host could not be resolved");
      body = await readResponse(handle.response, deadline, MAX_DOH_RESPONSE_BYTES);
    } catch (error) {
      handle.destroy();
      throw error;
    } finally {
      handle.close();
    }

    let payload: { Status?: unknown; Answer?: unknown };
    try {
      payload = JSON.parse(body.toString("utf8")) as { Status?: unknown; Answer?: unknown };
    } catch {
      throw new NativeWebError("Host could not be resolved");
    }
    if (payload.Status !== 0 || (payload.Answer !== undefined && !Array.isArray(payload.Answer))) {
      throw new NativeWebError("Host could not be resolved");
    }
    for (const answer of (payload.Answer ?? []) as Array<{ type?: unknown; data?: unknown }>) {
      if (answer.type !== query.recordType) continue;
      if (typeof answer.data !== "string" || isIP(answer.data) !== query.family) {
        throw new NativeWebError("Host could not be resolved");
      }
      addresses.push({ address: answer.data, family: query.family });
    }
  }

  if (!addresses.length) throw new NativeWebError("Host could not be resolved");
  if (addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new NativeWebError("Network address is not allowed");
  }
  return addresses;
}

function decompressor(encoding: string): Transform | undefined {
  if (encoding === "identity" || encoding === "") return undefined;
  if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
  if (encoding === "deflate") return createInflate();
  if (encoding === "br") return createBrotliDecompress();
  throw new NativeWebError("Unsupported response encoding");
}

function responseHeaders(response: IncomingMessage, decoded: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  const hopByHop = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ]);
  for (const [name, value] of Object.entries(response.headers)) {
    if (value === undefined || name === "set-cookie" || hopByHop.has(name)) continue;
    if (decoded && (name === "content-encoding" || name === "content-length")) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return headers;
}

function responseCookies(response: IncomingMessage): string[] | undefined {
  const cookies = response.headers["set-cookie"];
  if (Array.isArray(cookies)) return cookies;
  return cookies === undefined ? undefined : [cookies];
}

async function readResponse(
  response: IncomingMessage,
  deadline: Deadline,
  maxBytes = MAX_RESPONSE_BYTES,
): Promise<Buffer> {
  const encodings = String(response.headers["content-encoding"] ?? "identity")
    .split(",")
    .map((encoding) => encoding.trim().toLowerCase())
    .filter((encoding) => encoding && encoding !== "identity")
    .reverse();
  const transforms: Transform[] = [];
  let stream: Readable = response;
  for (const encoding of encodings) {
    const transform = decompressor(encoding);
    if (transform) {
      stream.once("error", (error) => transform.destroy(error));
      stream.pipe(transform);
      transforms.push(transform);
      stream = transform;
    }
  }

  const onAbort = () => {
    const error = new Error(deadline.timedOut() ? "Request timed out" : "Request cancelled");
    response.destroy(error);
    if (stream !== response) stream.destroy(error);
  };
  deadline.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of stream) {
      checkAborted(deadline);
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > maxBytes) {
        throw new NativeWebError(maxBytes === MAX_RESPONSE_BYTES ? "Response body exceeds 50 MiB" : "Response body exceeds limit");
      }
      chunks.push(bytes);
    }
    checkAborted(deadline);
    return Buffer.concat(chunks, length);
  } finally {
    deadline.signal.removeEventListener("abort", onAbort);
    if (!stream.readableEnded) {
      for (const transform of transforms) transform.destroy();
      if (!response.readableEnded && !response.destroyed) response.destroy();
    }
  }
}

function redirectedMethod(
  status: number,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
): { method: string; body: Buffer | undefined } {
  const rewrite = (status === 303 && method !== "HEAD") || ((status === 301 || status === 302) && method === "POST");
  if (!rewrite) return { method, body };
  clearBodyHeaders(headers);
  return { method: "GET", body: undefined };
}

function stripCredentials(headers: Record<string, string>): void {
  const allowed = new Set([
    "accept",
    "accept-language",
    "content-encoding",
    "content-length",
    "content-type",
    "user-agent",
  ]);
  for (const name of Object.keys(headers)) {
    if (!allowed.has(name)) delete headers[name];
  }
}

export async function fetchNativeWeb(
  input: NativeWebInput,
  signal: AbortSignal,
): Promise<NativeWebResponse> {
  const deadline = createDeadline(signal);
  try {
    checkAborted(deadline);
    let url = parseTarget(input.url);
    const body = decodeBody(input.body);
    let method = (input.method ?? "GET").toUpperCase();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Z]+$/.test(method) || method === "CONNECT") {
      throw new NativeWebError("Invalid request method");
    }
    let requestBody = body;
    const headers = requestHeaders(input.headers, requestBody);

    for (let redirects = 0; ; redirects += 1) {
      checkAborted(deadline);
      const proxy = resolveProxy(url);
      let handle: RequestHandle;
      if (proxy) {
        const addresses = await resolveTargetAddress(url, deadline, proxy);
        const pinnedAddress = addresses[0]!.address;
        handle = url.protocol === "https:"
          ? await openProxiedHttpsResponse(url, proxy, pinnedAddress, method, headers, requestBody, deadline)
          : await openProxiedHttpResponse(url, proxy, pinnedAddress, method, headers, requestBody, deadline);
      } else {
        handle = await openResponse(url, method, headers, requestBody, deadline);
      }
      const status = handle.response.statusCode ?? 0;
      const location = handle.response.headers.location;
      const isRedirect = [301, 302, 303, 307, 308].includes(status) && typeof location === "string";
      if (!isRedirect) {
        try {
          const bytes = await readResponse(handle.response, deadline);
          const cookies = responseCookies(handle.response);
          return {
            url: url.toString(),
            status,
            headers: responseHeaders(handle.response, Boolean(handle.response.headers["content-encoding"])),
            ...(cookies?.length ? { cookies } : {}),
            body: bytes.toString("base64"),
          };
        } catch (error) {
          handle.destroy();
          throw error;
        } finally {
          handle.close();
        }
      }

      try {
        if (redirects >= MAX_REDIRECTS) throw new NativeWebError("Too many redirects");
        let nextUrl: URL;
        try {
          nextUrl = parseTarget(new URL(location!, url).toString());
        } catch (error) {
          if (error instanceof NativeWebError) throw error;
          throw new NativeWebError("Invalid redirect URL");
        }
        if (nextUrl.origin !== url.origin) stripCredentials(headers);
        const nextRequest = redirectedMethod(status, method, headers, requestBody);
        method = nextRequest.method;
        requestBody = nextRequest.body;
        url = nextUrl;
      } finally {
        handle.destroy();
      }
    }
  } catch (error) {
    if (error instanceof NativeWebError) throw error;
    if (deadline.timedOut()) throw new NativeWebError("Request timed out");
    if (deadline.signal.aborted || signal.aborted) throw new NativeWebError("Request cancelled");
    throw new NativeWebError("Network request failed");
  } finally {
    deadline.close();
  }
}

/** Checks the initial native web target before a worker process is started. */
export async function validateNativeWebUrl(value: string, signal?: AbortSignal): Promise<void> {
  const deadline = createDeadline(signal ?? new AbortController().signal);
  try {
    checkAborted(deadline);
    const url = parseTarget(value);
    await resolveTargetAddress(url, deadline, resolveProxy(url));
  } catch (error) {
    if (error instanceof NativeWebError) throw error;
    if (deadline.timedOut()) throw new NativeWebError("Request timed out");
    if (deadline.signal.aborted || signal?.aborted) throw new NativeWebError("Request cancelled");
    throw new NativeWebError("Host could not be resolved");
  } finally {
    deadline.close();
  }
}
