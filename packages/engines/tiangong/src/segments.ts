/** Unicode code-point offsets, end exclusive; no character is dropped or duplicated. */
export const DETECTION_SEGMENTATION_VERSION = "unicode-1200-tail300-v1";
export interface DetectionSegment { readonly index: number; readonly start: number; readonly end: number; readonly text: string }
export function splitDetectionText(text: string): ReadonlyArray<DetectionSegment> {
  const chars = Array.from(text);
  const segments: DetectionSegment[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(chars.length, start + 1200);
    if (chars.length - end < 300) end = chars.length;
    segments.push({ index: segments.length, start, end, text: chars.slice(start, end).join("") });
    start = end;
  }
  return segments;
}
