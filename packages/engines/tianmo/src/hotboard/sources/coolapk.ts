// 酷安热榜:官方 v6/page/dataList 接口,按 RSSHub 方案生成 X-App-Token 签名头(原 coolapk/ 目录 index.ts+utils.ts 合并)。
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import * as cheerio from "cheerio";
import type { HotboardItem } from "../types.js";
import { fetchHotboardJson } from "../http.js";

function md5(value: string): string {
  return createHash("md5").update(value).digest("hex");
}

// 随机设备 ID 与 token 签名算法来自 RSSHub lib/routes/coolapk/utils.ts。
function getRandomDeviceId(): string {
  const lengths = [10, 6, 6, 6, 14];
  return lengths.map((length) => Math.random().toString(36).substring(2, length)).join("-");
}

function genAppToken(): string {
  const deviceId = getRandomDeviceId();
  const now = Math.round(Date.now() / 1000);
  const hexNow = `0x${now.toString(16)}`;
  const md5Now = md5(now.toString());
  const raw = `token://com.coolapk.market/c67ef5943784d09750dcfbb31020f0ab?${md5Now}$${deviceId}&com.coolapk.market`;
  const token = md5(Buffer.from(raw, "utf-8").toString("base64"));
  return `${token}${deviceId}${hexNow}`;
}

async function genHeaders(): Promise<Record<string, string>> {
  return {
    "X-Requested-With": "XMLHttpRequest",
    "X-App-Id": "com.coolapk.market",
    "X-App-Token": genAppToken(),
    "X-Sdk-Int": "29",
    "X-Sdk-Locale": "zh-CN",
    "X-App-Version": "11.0",
    "X-Api-Version": "11",
    "X-App-Code": "2101202",
    "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 10; Redmi K30 5G MIUI/V12.0.3.0.QGICMXM) (#Build; Redmi; Redmi K30 5G; QKQ1.191222.002 test-keys; 10) +CoolMarket/11.0-2101202",
  };
}

interface CoolapkDataListResponse {
  data?: ReadonlyArray<{
    id: string;
    message: string;
    editor_title: string;
    url: string;
    targetRow?: { subTitle?: string };
  }>;
}

export const coolapkHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await fetchHotboardJson<CoolapkDataListResponse>(
    "https://api.coolapk.com/v6/page/dataList?url=%2Ffeed%2FstatList%3FcacheExpires%3D300%26statType%3Dday%26sortField%3Ddetailnum%26title%3D%E4%BB%8A%E6%97%A5%E7%83%AD%E9%97%A8&title=%E4%BB%8A%E6%97%A5%E7%83%AD%E9%97%A8&subTitle=&page=1",
    await genHeaders(),
  );
  const list = (payload.data ?? []).filter((entry) => entry.id);
  if (list.length === 0) throw new Error("酷安热榜未返回可用条目");
  return list.map((entry) => ({
    id: entry.id,
    title: entry.editor_title || (cheerio.load(entry.message).text().split("\n")[0] ?? ""),
    url: `https://www.coolapk.com${entry.url}`,
    ...(entry.targetRow?.subTitle ? { heatLabel: entry.targetRow.subTitle } : {}),
  }));
};
