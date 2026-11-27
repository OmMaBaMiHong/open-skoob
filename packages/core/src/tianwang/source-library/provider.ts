export type TianwangSourceAvailability = "downloadable" | "authentication_required" | "metadata_only" | "blocked";
export type TianwangSourceRightsBasis = "public_domain" | "licensed" | "user_authorized" | "unknown";
export type TianwangDeclaredEncoding = "utf-8" | "gb18030" | "unknown";

export interface TianwangSourceCandidate {
  readonly id: string;
  readonly providerId: string;
  readonly title: string;
  readonly author: string;
  readonly sourceUrl: string;
  readonly availability: TianwangSourceAvailability;
  readonly rightsBasis: TianwangSourceRightsBasis;
  readonly declaredEncoding: TianwangDeclaredEncoding;
  readonly completeness: number;
}

export interface TianwangSourceSearchInput {
  readonly title: string;
  readonly author?: string;
}

export interface TianwangSourceProvider {
  readonly id: string;
  search(input: TianwangSourceSearchInput): Promise<ReadonlyArray<TianwangSourceCandidate>>;
}

export type TianwangProviderFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface GutendexSourceProviderOptions {
  readonly fetch?: TianwangProviderFetch;
  readonly endpoint?: string;
}

const GutendexResponseSchema = z.object({
  results: z.array(z.object({
    id: z.number().int().positive(),
    title: z.string().min(1),
    authors: z.array(z.object({ name: z.string().min(1) }).strict()),
    copyright: z.boolean().nullable().optional(),
    formats: z.record(z.string(), z.string().url()),
  }).strict()),
}).strict();

export function createGutendexSourceProvider(
  options: GutendexSourceProviderOptions = {},
): TianwangSourceProvider {
  const fetcher = options.fetch ?? globalThis.fetch;
  const endpoint = options.endpoint ?? "https://gutendex.com/books";
  return {
    id: "gutendex",
    async search(input) {
      const title = input.title.trim();
      if (!title) throw new Error("Gutendex source search requires a title.");
      const response = await fetcher(`${endpoint}?search=${encodeURIComponent(title)}`);
      if (!response.ok) throw new Error(`Gutendex source search failed with HTTP ${response.status}.`);
      const parsed = GutendexResponseSchema.parse(await response.json());
      const author = input.author?.trim().toLocaleLowerCase();
      return parsed.results
        .filter((book) => !author || book.authors.some((entry) => entry.name.toLocaleLowerCase().includes(author)))
        .map(candidateFromGutendexBook);
    },
  };
}

export function rankTianwangSourceCandidates(
  candidates: ReadonlyArray<TianwangSourceCandidate>,
): ReadonlyArray<TianwangSourceCandidate> {
  const ids = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate.id.trim() || ids.has(candidate.id)) throw new Error(`Duplicate or empty Tianwang source candidate id: ${candidate.id}`);
    if (!candidate.title.trim() || !candidate.author.trim()) throw new Error(`Tianwang source candidate ${candidate.id} has incomplete metadata.`);
    if (!Number.isFinite(candidate.completeness) || candidate.completeness < 0 || candidate.completeness > 1) {
      throw new Error(`Tianwang source candidate ${candidate.id} has invalid completeness.`);
    }
    ids.add(candidate.id);
  }
  return [...candidates].sort((left, right) => {
    const availability = availabilityRank(left) - availabilityRank(right);
    if (availability !== 0) return availability;
    const rights = rightsRank(left) - rightsRank(right);
    if (rights !== 0) return rights;
    const completeness = right.completeness - left.completeness;
    if (completeness !== 0) return completeness;
    const encoding = encodingRank(left.declaredEncoding) - encodingRank(right.declaredEncoding);
    return encoding || left.id.localeCompare(right.id);
  });
}

function availabilityRank(candidate: TianwangSourceCandidate): number {
  return candidate.availability === "downloadable" ? 0
    : candidate.availability === "authentication_required" ? 1
      : candidate.availability === "metadata_only" ? 2 : 3;
}

function rightsRank(candidate: TianwangSourceCandidate): number {
  return candidate.rightsBasis === "public_domain" ? 0
    : candidate.rightsBasis === "licensed" ? 1
      : candidate.rightsBasis === "user_authorized" ? 2 : 3;
}

function encodingRank(encoding: TianwangDeclaredEncoding): number {
  return encoding === "utf-8" ? 0 : encoding === "gb18030" ? 1 : 2;
}

function candidateFromGutendexBook(book: z.infer<typeof GutendexResponseSchema>["results"][number]): TianwangSourceCandidate {
  const plainText = Object.entries(book.formats)
    .find(([contentType, url]) => /^text\/plain(?:;|$)/iu.test(contentType) && new URL(url).protocol === "https:");
  const publicDomain = book.copyright === false;
  return {
    id: `gutendex-${book.id}`,
    providerId: "gutendex",
    title: book.title,
    author: book.authors.map((author) => author.name).join(", ") || "Unknown",
    sourceUrl: plainText?.[1] ?? `https://gutendex.com/books/${book.id}`,
    availability: plainText && publicDomain ? "downloadable" : "metadata_only",
    rightsBasis: publicDomain ? "public_domain" : "unknown",
    declaredEncoding: plainText?.[0].toLocaleLowerCase().includes("utf-8") ? "utf-8" : "unknown",
    completeness: plainText ? 1 : 0,
  };
}
import { z } from "zod";
