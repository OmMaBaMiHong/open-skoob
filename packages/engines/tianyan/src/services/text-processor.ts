/**
 * Text Processing Service
 * Translated from backend/app/services/text_processor.py
 */

export class TextProcessorService {

  /**
   * Split text into chunks with overlap.
   * Translates split_text_into_chunks() from backend/app/utils/file_parser.py
   */
  splitText(
    text: string,
    chunkSize: number = 500,
    overlap: number = 50,
  ): string[] {
    return this._splitTextIntoChunks(text, chunkSize, overlap);
  }

  /**
   * Preprocess text — strips token-wasting artifacts before LLM ingestion.
   *
   * Filters (in order):
   * 1. Base64 data URIs (embedded images in PDFs/HTML)
   * 2. <script> and <style> blocks
   * 3. Navigation boilerplate (cookie banners, copyright, social links)
   * 4. HTML entities and residual tags
   * 5. Normalize line breaks
   * 6. Collapse excessive blank lines
   * 7. Deduplicate repeated lines (headers/footers in multi-page PDFs)
   * 8. Strip per-line whitespace
   */
  preprocessText(text: string): string {
    let result = text;

    // --- Base64 data URIs (PDFs sometimes embed images) ---
    result = result.replace(
      /data:[a-z]+\/[a-z+\-.]+;base64,[A-Za-z0-9+/=]{50,}/gi,
      '[base64-removed]',
    );
    result = result.replace(
      /!\[.*?\]\(data:[^)]+\)/gi,
      '[image-removed]',
    );

    // --- Script and style blocks ---
    result = result.replace(/<script[\s\S]*?<\/script>/gi, '');
    result = result.replace(/<style[\s\S]*?<\/style>/gi, '');

    // --- Navigation boilerplate ---
    const boilerplatePatterns = [
      /^\s*(skip\s*to|hyppää|siirry)\s*(content|main|navigation|sisältöön).*/gim,
      /^\s*(we use cookies|this site uses cookies|cookie policy|accept(?:ing)? cookies).*/gim,
      /^\s*(all rights reserved|©\s*\d{4}|copyright\s*\d{4}).*/gim,
      /^\s*(follow us on|like us on|facebook|twitter\/x|instagram|linkedin|youtube|tiktok)\s*$/gim,
      /^\s*(powered by|made with|built with)\s*.{0,60}$/gim,
      /^\s*(sitemap|xml sitemap|breadcrumb):?.*/gim,
      /^\s*(loading|please wait)\s*.{0,20}$/gim,
    ];
    for (const pattern of boilerplatePatterns) {
      result = result.replace(pattern, '');
    }

    // --- HTML entities and residual tags ---
    result = result.replace(/&amp;/g, '&');
    result = result.replace(/&lt;/g, '<');
    result = result.replace(/&gt;/g, '>');
    result = result.replace(/&nbsp;/g, ' ');
    result = result.replace(/&quot;/g, '"');
    result = result.replace(/&#\d+;/g, ' ');
    result = result.replace(/&[a-z]+;/gi, ' ');
    result = result.replace(/<[^>]{1,150}>/g, ' ');

    // --- Normalize line breaks ---
    result = result.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    // --- Collapse excessive blank lines ---
    result = result.replace(/\n{3,}/g, '\n\n');

    // --- Citation marker blocks (PDF extraction artifacts) ---
    const rawLines = result.split('\n');

    const _looksLikeCitation = (line: string): boolean => {
      const s = line.trim();
      if (!s || s.length > 60) return false;
      let core = s.replace(/\s*\+\s*\d+$/, '');
      core = core.replace(/…$/, '');
      if (!core) return false;
      const words = core.split(/\s+/);
      if (words.length > 5 || words.length === 0) return false;
      if (words.some((w) => /\d/.test(w))) return false;
      if (words.some((w) => w.length > 2 && w[0] === w[0].toLowerCase() && w[0] !== w[0].toUpperCase())) return false;
      if (/[.,:;!?)"]$/.test(core)) return false;
      return true;
    };

    const isCite = rawLines.map((l) => _looksLikeCitation(l));
    const keep = new Array(rawLines.length).fill(true);

    let i = 0;
    while (i < rawLines.length) {
      if (!isCite[i]) {
        i++;
        continue;
      }
      // Found a citation line — scan ahead for a cluster
      const cluster: number[] = [i];
      let j = i + 1;
      while (j < rawLines.length) {
        if (isCite[j]) {
          cluster.push(j);
          j++;
        } else if (!rawLines[j].trim()) {
          j++; // blank line, keep scanning
        } else {
          break;
        }
      }
      if (cluster.length >= 2) {
        // Mark the entire run (including blanks) for removal
        for (let idx = i; idx < j; idx++) {
          keep[idx] = false;
        }
      }
      i = j;
    }
    result = rawLines.filter((_l, idx) => keep[idx]).join('\n');
    result = result.replace(/\n{3,}/g, '\n\n');

    // --- Deduplicate repeated lines (e.g. headers/footers in PDFs) ---
    const lines = result.split('\n');
    const seenCounts: Map<string, number> = new Map();
    const deduped: string[] = [];
    for (const line of lines) {
      const key = line.trim().toLowerCase();
      if (key.length < 8) {
        deduped.push(line);
        continue;
      }
      const count = seenCounts.get(key) ?? 0;
      if (count < 2) {
        deduped.push(line);
        seenCounts.set(key, count + 1);
      }
    }
    result = deduped.join('\n');

    // --- Strip per-line whitespace ---
    result = result
      .split('\n')
      .map((l) => l.trim())
      .join('\n');

    return result.trim();
  }

  /**
   * Split text into smaller chunks, trying to split at sentence boundaries.
   * Translates split_text_into_chunks() from backend/app/utils/file_parser.py
   */
  private _splitTextIntoChunks(
    text: string,
    chunkSize: number = 500,
    overlap: number = 50,
  ): string[] {
    if (text.length <= chunkSize) {
      return text.trim() ? [text] : [];
    }

    const chunks: string[] = [];
    let start = 0;

    while (start < text.length) {
      let end = start + chunkSize;

      // Try to split at sentence boundaries
      if (end < text.length) {
        const sentenceSeps = ['。', '！', '？', '.\n', '!\n', '?\n', '\n\n', '. ', '! ', '? '];
        for (const sep of sentenceSeps) {
          const searchRegion = text.substring(start, end);
          const lastSep = searchRegion.lastIndexOf(sep);
          if (lastSep !== -1 && lastSep > chunkSize * 0.3) {
            end = start + lastSep + sep.length;
            break;
          }
        }
      }

      const chunk = text.substring(start, end).trim();
      if (chunk) {
        chunks.push(chunk);
      }

      // Next chunk starts from the overlap position
      start = end < text.length ? end - overlap : text.length;
    }

    return chunks;
  }
}