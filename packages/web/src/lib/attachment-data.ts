/** Decode locally so attachment reads work under the page's connect-src policy. */
export function attachmentBytes(dataUrl: string) {
  const separator = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || separator < 0) throw new Error("Invalid attachment data");
  const header = dataUrl.slice(0, separator);
  const payload = dataUrl.slice(separator + 1);
  return /;base64$/i.test(header)
    ? Uint8Array.from(atob(payload), char => char.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(payload));
}
