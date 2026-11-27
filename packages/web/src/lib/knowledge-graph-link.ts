/** Web and packaged clients share the same cloud page, never a local WebView address. */
export function knowledgeGraphLink(graphId: string): string {
  const url = new URL("/knowledge-graph", "https://skoob.cc");
  // `cloud:` identifies the client's proxy; the official platform uses the original ID.
  url.searchParams.set("graphId", graphId.startsWith("cloud:") ? graphId.slice("cloud:".length) : graphId);
  return url.toString();
}
