import { createHash } from "node:crypto";
import type { RadarSource } from "@skoob/core";
import type { TrendFetchContext } from "../model.js";
import type { RawTrendItem } from "../model.js";
import type { TrendSource } from "../source.js";

export class RankingTrendSource implements TrendSource {
  readonly id: string;
  private readonly sourceUrl: string;
  private readonly source: RadarSource;

  constructor(options: { readonly sourceId: string; readonly sourceUrl: string; readonly source: RadarSource }) {
    this.id = options.sourceId;
    this.sourceUrl = new URL(options.sourceUrl).toString();
    this.source = options.source;
  }

  async fetch(context: TrendFetchContext): Promise<ReadonlyArray<RawTrendItem>> {
    const rankings = await this.source.fetch({ signal: context.signal, strict: true });
    return rankings.entries.map((entry, index) => {
      const summary = [entry.category, entry.extra].filter(Boolean).join(" ");
      const identity = `${this.id}\n${entry.title}\n${entry.author}\n${index + 1}`;
      const content = `${entry.title}\n${summary}`;
      return {
        id: `${this.id}:${createHash("sha256").update(identity).digest("hex").slice(0, 24)}`,
        sourceId: this.id,
        sourceUrl: this.sourceUrl,
        title: entry.title,
        summary,
        capturedAt: context.scheduledAt,
        rank: index + 1,
        contentSha256: createHash("sha256").update(content).digest("hex"),
      };
    });
  }
}
