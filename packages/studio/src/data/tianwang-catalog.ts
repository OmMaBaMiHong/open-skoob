export interface TianwangStage {
  readonly id: string;
  readonly name: string;
  readonly status: "completed" | "failed" | "pending";
}

export interface TianwangSource {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly status: "partial" | "ready";
  readonly progress: number;
  readonly currentStage: string;
  readonly chapterCount: number;
  readonly characterCount: number;
  readonly ontologyEntityTypes: number;
  readonly graph: {
    readonly nodes: number;
    readonly edges: number;
  };
  readonly stages: ReadonlyArray<TianwangStage>;
  readonly note: string;
  readonly source: string;
}

export type TianwangDeconstructionStatus = "not_started" | "failed" | "partial" | "ready";

export interface TianwangBook {
  readonly title: string;
  readonly slug: string;
  readonly year: string;
  readonly category: string;
  readonly tags: ReadonlyArray<string>;
  readonly shortDescription: string;
  readonly deconstructionStatus: TianwangDeconstructionStatus;
  readonly sourceId?: string;
}

export interface TianwangAuthor {
  readonly name: string;
  readonly slug: string;
  readonly category: string;
  readonly label: string;
  readonly shortBio: string;
  readonly bookCount: number;
  readonly books: ReadonlyArray<TianwangBook>;
}

export interface TianwangCatalog {
  readonly migratedAt: string;
  readonly sources: ReadonlyArray<TianwangSource>;
  readonly authors: ReadonlyArray<TianwangAuthor>;
  readonly summary: {
    readonly authorCount: number;
    readonly bookCount: number;
    readonly notStartedCount: number;
    readonly platinumCount: number;
    readonly twelveKingCount: number;
  };
}

const TIANWANG_SOURCES: ReadonlyArray<TianwangSource> = [];

const TIANWANG_AUTHOR_CATALOG: ReadonlyArray<TianwangAuthor> = TIANWANG_AUTHORS.map((author) => ({
  name: author.name,
  slug: author.slug,
  category: author.category,
  label: author.label,
  shortBio: author.short_bio,
  bookCount: author.book_count,
  books: author.books.map((book): TianwangBook => {
    const source = TIANWANG_SOURCES.find((item) => item.author === author.name && item.title === book.title);
    return {
      title: book.title,
      slug: book.slug,
      year: book.year,
      category: book.category,
      tags: book.tags,
      shortDescription: book.short_desc,
      deconstructionStatus: source?.status === "ready" ? "ready" : source ? "failed" : "not_started",
      ...(source ? { sourceId: source.id } : {}),
    };
  }),
}));

const tianwangBookCount = TIANWANG_AUTHOR_CATALOG.reduce((total, author) => total + author.books.length, 0);
const tianwangNotStartedCount = TIANWANG_AUTHOR_CATALOG.reduce(
  (total, author) => total + author.books.filter((book) => book.deconstructionStatus === "not_started").length,
  0,
);

export const TIANWANG_CATALOG: TianwangCatalog = {
  migratedAt: "2026-07-24",
  sources: TIANWANG_SOURCES,
  authors: TIANWANG_AUTHOR_CATALOG,
  summary: {
    authorCount: TIANWANG_AUTHOR_CATALOG.length,
    bookCount: tianwangBookCount,
    notStartedCount: tianwangNotStartedCount,
    platinumCount: TIANWANG_AUTHOR_CATALOG.filter((author) => author.category === "qidian_platinum").length,
    twelveKingCount: TIANWANG_AUTHOR_CATALOG.filter((author) => author.category === "qidian_12king").length,
  },
};
import { TIANWANG_AUTHORS } from "@skoob/tianwang";
