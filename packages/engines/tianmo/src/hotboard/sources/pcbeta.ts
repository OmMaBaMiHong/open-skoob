// 远景论坛 Win11 版块:官方 Discuz RSS 输出(fid=563)。
import type { HotboardItem } from "../types.js";
import { fetchHotboardRss } from "../rss.js";

export const pcbetaWindows11Hotboard = async (): Promise<ReadonlyArray<HotboardItem>> =>
  fetchHotboardRss("https://bbs.pcbeta.com/forum.php?mod=rss&fid=563&auth=0");
