import { isIP } from "node:net";
import { lookup } from "node:dns/promises";

export type TianwangHostResolver = (hostname: string) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

export interface TianwangHttpPolicyOptions {
  readonly resolveHost?: TianwangHostResolver;
}

export async function assertTianwangSourceUrl(value: string, options: TianwangHttpPolicyOptions = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Tianwang source URL is invalid: ${value}`);
  }
  if (url.protocol !== "https:") throw new Error("Tianwang source URL must use HTTPS.");
  if (url.username || url.password) throw new Error("Tianwang source URL must not contain credentials.");
  if (url.port && url.port !== "443") throw new Error("Tianwang source URL must use the HTTPS default port.");
  const resolver = options.resolveHost ?? defaultResolver;
  const addresses = isIP(url.hostname) ? [{ address: url.hostname, family: isIP(url.hostname) }] : await resolver(url.hostname);
  if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error(`Tianwang source URL resolves to a private or unavailable address: ${url.hostname}`);
  }
  return url;
}

async function defaultResolver(hostname: string): Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>> {
  return lookup(hostname, { all: true, verbatim: true });
}

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [first, second] = address.split(".").map(Number);
    return first === 0 || first === 10 || first === 127 || first === 169 && second === 254
      || first === 172 && second >= 16 && second <= 31 || first === 192 && second === 168 || first >= 224;
  }
  const compact = address.toLowerCase();
  return compact === "::1" || compact.startsWith("fc") || compact.startsWith("fd") || compact.startsWith("fe80:") || compact === "::";
}
