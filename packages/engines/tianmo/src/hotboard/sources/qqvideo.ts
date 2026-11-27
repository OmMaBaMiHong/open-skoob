// 腾讯视频热搜:pbaccess.video.qq.com getCard POST 接口(需 v.qq.com Referer),取电视剧频道热搜榜卡片。
import type { HotboardItem } from "../types.js";

const REQUEST_URL = "https://pbaccess.video.qq.com/trpc.vector_layout.page_view.PageService/getCard?video_appid=3000010&vversion_platform=2";
const TIMEOUT_MS = 10_000;
const HEADERS: Readonly<Record<string, string>> = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "accept": "application/json, text/plain, */*",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  "content-type": "application/json",
  "referer": "https://v.qq.com/",
};

interface QqVideoCard {
  id?: string;
  params?: { title?: string; sub_title?: string };
}

interface QqVideoCardResponse {
  ret?: number;
  msg?: string;
  data?: {
    card?: {
      children_list?: { list?: { cards?: ReadonlyArray<QqVideoCard> } };
    };
  };
}

/** 与 newsnow 源逐字段一致的请求体(mvl 策略参数为接口必填)。 */
const REQUEST_BODY = {
  page_params: {
    rank_channel_id: "100113",
    rank_name: "HotSearch",
    rank_page_size: "30",
    tab_mvl_sub_mod_id: "792ac_19e77Sub_1b2",
    tab_name: "热搜榜",
    tab_type: "hot_rank",
    tab_vl_data_src: "f5200deb4596bbf3",
    page_id: "scms_shake",
    page_type: "scms_shake",
    source_key: "",
    tag_id: "",
    tag_type: "",
    new_mark_label_enabled: "1",
  },
  page_context: {
    page_index: "1",
  },
  flip_info: {
    page_strategy_id: "",
    page_module_id: "792ac_19e77",
    module_strategy_id: {},
    sub_module_id: "20251106065177",
    flip_params: {
      folding_screen_show_num: "",
      is_mvl: "1",
      mvl_strategy_info:
        "{\"default_strategy_id\":\"06755800b45b49238582a6fa1ad0f5c5\",\"default_version\":\"3836\",\"hit_page_uuid\":\"b5080d97dc694a5fb50eb9e7c99326ac\",\"hit_tab_info\":null,\"gray_status_info\":null,\"bypass_to_un_exp_id\":\"\"}",
      mvl_sub_mod_id: "20251106065177",
      pad_post_show_num: "",
      pad_pro_post_show_num: "",
      pad_pro_small_hor_pic_display_num: "",
      pad_small_hor_pic_display_num: "",
      page_id: "scms_shake",
      page_num: "0",
      page_type: "scms_shake",
      post_show_num: "",
      shake_size: "",
      small_hor_pic_display_num: "",
      source_key: "100113",
      un_policy_id: "06755800b45b49238582a6fa1ad0f5c5",
      un_strategy_id: "06755800b45b49238582a6fa1ad0f5c5",
    },
    relace_children_key: [],
  },
};

/** http.ts 仅有 GET 助手,这里按其约定实现 POST JSON(浏览器 UA/10s 超时/非 2xx 抛错)。 */
async function postHotboardJson<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  return await response.json() as T;
}

export const qqvideoTvHotsearchHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const payload = await postHotboardJson<QqVideoCardResponse>(REQUEST_URL, REQUEST_BODY);
  const cards = payload.data?.card?.children_list?.list?.cards ?? [];
  const items = cards.flatMap((card): HotboardItem[] => {
    const title = card.params?.title ?? "";
    if (!card.id || !title) return [];
    return [{
      id: card.id,
      title,
      url: `https://v.qq.com/x/cover/${card.id}.html`,
      ...(card.params?.sub_title ? { summary: card.params.sub_title } : {}),
    }];
  });
  if (items.length === 0) throw new Error("腾讯视频热搜未返回可用条目");
  return items;
};
