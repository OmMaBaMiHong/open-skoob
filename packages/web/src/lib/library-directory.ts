import type { ReactNode } from "react";

export type LibraryWorkKind = "long" | "short" | "deconstruction";

export interface LibraryDirectoryCard {
  updatedAt?: string | null;
  node: ReactNode;
}

export function newestLibraryCards(cards: LibraryDirectoryCard[]) {
  return cards.map(card => {
    const time = Date.parse(card.updatedAt ?? "");
    return { card, time: Number.isFinite(time) ? time : -Infinity };
  }).sort((left, right) => left.time === right.time ? 0 : right.time - left.time).map(({ card }) => card.node);
}
