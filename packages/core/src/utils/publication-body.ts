/** Keep publisher packaging in the original file, but outside the novel analysis copy. */
export function publicationBody(text: string): string {
  const start = /^\*\*\* START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\r\n]*\*\*\*[^\S\r\n]*(?:\r?\n|$)/im.exec(text);
  if (!start) return text;
  const bodyStart = start.index + start[0].length;
  const tail = text.slice(bodyStart);
  const end = /^\*\*\* END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\r\n]*\*\*\*[^\S\r\n]*(?:\r?\n|$)/im.exec(tail);
  // Only a complete, explicit publisher wrapper establishes a body boundary.
  return end ? tail.slice(0, end.index).trim() : text;
}
