export function localCompanionArtworkBase(skin: string, action = "waving"): string | undefined {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(globalThis.location?.hostname ?? "")) return;
  return `/brand/local-companions/${skin}/${action}`;
}
