import { createRequire } from "node:module";

interface NativePdfResult {
  markdown: string;
  title?: string;
  pageCount: number;
  pagesNeedingOcr: number[];
  hasEncodingIssues: boolean;
}

interface NativeBindings {
  htmlToMarkdown(html: string, options?: { cleanContent?: boolean; skipImages?: boolean }): Promise<string>;
  pdfToMarkdown(input: Uint8Array): Promise<NativePdfResult>;
  notebookToEditableText(json: string, displayPath: string): string;
}

let bindings: NativeBindings | undefined;

function nativeBindings(): NativeBindings {
  if (bindings) return bindings;
  const localRequire = createRequire(import.meta.url);
  const packageEntry = localRequire.resolve("@oh-my-pi/pi-natives");
  const packageRequire = createRequire(packageEntry);
  const platformPackage = `@oh-my-pi/pi-natives-${process.platform}-${process.arch}`;
  try {
    const nativePath = packageRequire.resolve(platformPackage);
    bindings = packageRequire(nativePath) as NativeBindings;
    return bindings;
  } catch (cause) {
    throw new Error(`Native document conversion is unavailable for ${process.platform}-${process.arch}`, { cause });
  }
}

export function convertHtmlToMarkdown(html: string): Promise<string> {
  return nativeBindings().htmlToMarkdown(html, { cleanContent: true });
}

export function convertPdfToMarkdown(bytes: Uint8Array): Promise<NativePdfResult> {
  return nativeBindings().pdfToMarkdown(bytes);
}

export function convertNotebookToText(json: string, displayPath: string): string {
  return nativeBindings().notebookToEditableText(json, displayPath);
}
