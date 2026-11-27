// Steam 在线榜:商店统计页 HTML 解析,当前在线人数映射到 heat/heatLabel。
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardText, parseHotboardNumber } from "../http.js";

export const steamHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const html = await fetchHotboardText("https://store.steampowered.com/stats/stats/");
  const $ = cheerio.load(html);
  const items: HotboardItem[] = [];
  $("#detailStats tr.player_count_row").each((_, element) => {
    const $row = $(element);
    const $link = $row.find("a.gameLink");
    const url = $link.attr("href");
    const title = $link.text().trim();
    const currentPlayers = $row.find("td:first-child .currentServers").text().trim();
    if (!url || !title || !currentPlayers) return;
    const heat = parseHotboardNumber(currentPlayers);
    items.push({
      id: url,
      title,
      url,
      heatLabel: currentPlayers,
      ...(heat !== undefined ? { heat } : {}),
    });
  });
  if (items.length === 0) throw new Error("Steam 在线榜未返回可用条目");
  return items;
};
