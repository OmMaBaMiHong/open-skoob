import type { HotboardCategory, HotboardCategoryId, HotboardDefinition, HotboardItem } from "./types.js";
import { fanqieFictionBoard, fanqieFictionBlackBoard } from "./sources/fiction/fanqie.js";
import { qidianFictionBoard } from "./sources/fiction/qidian.js";
import { qimaoFictionBoard } from "./sources/fiction/qimao.js";
import { jjwxcFictionBoard } from "./sources/fiction/jjwxc.js";
import { dianzhongShortBoard, heiyanShortBoard } from "./sources/fiction/short.js";
import { baiduHotboard } from "./sources/baidu.js";
import { weiboHotboard } from "./sources/weibo.js";
import { zhihuHotboard } from "./sources/zhihu.js";
import { douyinHotboard } from "./sources/douyin.js";
import { bilibiliHotboard, bilibiliHotVideoHotboard, bilibiliRankingHotboard } from "./sources/bilibili.js";
import { toutiaoHotboard } from "./sources/toutiao.js";
import { thepaperHotboard } from "./sources/thepaper.js";
import { tiebaHotboard } from "./sources/tieba.js";
import { tencentHotboard } from "./sources/tencent.js";
import { hupuHotboard } from "./sources/hupu.js";
import { doubanHotboard } from "./sources/douban.js";
import { ithomeHotboard } from "./sources/ithome.js";
import { juejinHotboard } from "./sources/juejin.js";
import { wallstreetcnHotboard } from "./sources/wallstreetcn.js";
import { wallstreetcnQuickHotboard } from "./sources/wallstreetcn-extra.js";
import { clsHotHotboard } from "./sources/cls.js";
import { xueqiuHotstockHotboard } from "./sources/xueqiu.js";
import { gelonghuiHotboard } from "./sources/gelonghui.js";
import { fastbullFlashHotboard } from "./sources/fastbull.js";
import { jin10Hotboard } from "./sources/jin10.js";
import { mktnewsFlashHotboard } from "./sources/mktnews.js";
import { kuaishouHotboard } from "./sources/kuaishou.js";
import { ifengHotboard } from "./sources/ifeng.js";
import { nowcoderHotboard } from "./sources/nowcoder.js";
import { qqvideoTvHotsearchHotboard } from "./sources/qqvideo.js";
import { iqiyiHotRanklistHotboard } from "./sources/iqiyi.js";
import { freebufHotboard } from "./sources/freebuf.js";
import { chongbuluoHotHotboard } from "./sources/chongbuluo.js";
import { smzdmHotboard } from "./sources/smzdm.js";
import { ghxiHotboard } from "./sources/ghxi.js";
import { v2exShareHotboard } from "./sources/v2ex.js";
import { kr36Hotboard } from "./sources/36kr.js";
import { coolapkHotboard } from "./sources/coolapk.js";
import { pcbetaWindows11Hotboard } from "./sources/pcbeta.js";
import { solidotHotboard } from "./sources/solidot.js";
import { hackernewsHotboard } from "./sources/hackernews.js";
import { producthuntHotboard } from "./sources/producthunt.js";
import { githubTrendingTodayHotboard } from "./sources/github.js";
import { sspaiHotboard } from "./sources/sspai.js";
import { aihotHotboard } from "./sources/aihot.js";
import { linuxdoHotboard } from "./sources/linuxdo.js";
import { zaobaoHotboard } from "./sources/zaobao.js";
import { sputniknewscnHotboard } from "./sources/sputniknewscn.js";
import { cankaoxiaoxiHotboard } from "./sources/cankaoxiaoxi.js";
import { kaopuHotboard } from "./sources/kaopu.js";
import { steamHotboard } from "./sources/steam.js";

export type HotboardGetter = () => Promise<ReadonlyArray<HotboardItem>>;

export interface HotboardSource extends HotboardDefinition {
  readonly fetch: HotboardGetter;
}

/** 分类展示名。网文（fiction）是本平台主打，永远排第一。 */
export const HOTBOARD_CATEGORIES: ReadonlyArray<HotboardCategory> = [
  { id: "fiction", name: "网文" },
  { id: "china", name: "国内热榜" },
  { id: "entertainment", name: "文娱" },
  { id: "tech", name: "科技" },
  { id: "finance", name: "财经" },
  { id: "world", name: "国际" },
];

/**
 * 新闻热点平台注册表：domain 统一标 news，聚合/脑洞消费只吃这一族。
 * 新增平台=加一个 sources/*.ts + 这里一行。
 */
const NEWS_SOURCES = [
  { id: "baidu", name: "百度热搜", category: "china", home: "https://top.baidu.com/board", fetch: baiduHotboard },
  { id: "weibo", name: "微博热搜", category: "china", home: "https://weibo.com/hot/search", fetch: weiboHotboard },
  { id: "zhihu", name: "知乎热榜", category: "china", home: "https://www.zhihu.com/hot", fetch: zhihuHotboard },
  { id: "douyin", name: "抖音热点", category: "china", home: "https://www.douyin.com/hot", fetch: douyinHotboard },
  { id: "bilibili", name: "哔哩哔哩热搜", category: "china", home: "https://www.bilibili.com/v/popular/all", fetch: bilibiliHotboard },
  { id: "bilibili-hot-video", name: "哔哩哔哩热门视频", category: "entertainment", home: "https://www.bilibili.com/v/popular/all", fetch: bilibiliHotVideoHotboard },
  { id: "bilibili-ranking", name: "哔哩哔哩排行榜", category: "entertainment", home: "https://www.bilibili.com/v/popular/rank", fetch: bilibiliRankingHotboard },
  { id: "toutiao", name: "今日头条", category: "china", home: "https://www.toutiao.com/", fetch: toutiaoHotboard },
  { id: "thepaper", name: "澎湃新闻", category: "china", home: "https://www.thepaper.cn/", fetch: thepaperHotboard },
  { id: "tieba", name: "百度贴吧热议", category: "china", home: "https://tieba.baidu.com/hottopic/browse/hottopic", fetch: tiebaHotboard },
  { id: "tencent", name: "腾讯新闻", category: "china", home: "https://news.qq.com/", fetch: tencentHotboard },
  { id: "kuaishou", name: "快手热榜", category: "china", home: "https://www.kuaishou.com/", fetch: kuaishouHotboard },
  { id: "ifeng", name: "凤凰网资讯", category: "china", home: "https://www.ifeng.com/", fetch: ifengHotboard },
  { id: "chongbuluo-hot", name: "虫部落热帖", category: "china", home: "https://www.chongbuluo.com/", fetch: chongbuluoHotHotboard },
  { id: "smzdm", name: "什么值得买日报", category: "china", home: "https://www.smzdm.com/", fetch: smzdmHotboard },
  { id: "hupu", name: "虎扑热帖", category: "entertainment", home: "https://bbs.hupu.com/topic-daily-hot", fetch: hupuHotboard },
  { id: "douban", name: "豆瓣热门电影", category: "entertainment", home: "https://movie.douban.com/", fetch: doubanHotboard },
  { id: "qqvideo-tv-hotsearch", name: "腾讯视频热搜", category: "entertainment", home: "https://v.qq.com/", fetch: qqvideoTvHotsearchHotboard },
  { id: "iqiyi-hot-ranklist", name: "爱奇艺热榜", category: "entertainment", home: "https://www.iqiyi.com/", fetch: iqiyiHotRanklistHotboard },
  { id: "ithome", name: "IT之家", category: "tech", home: "https://www.ithome.com/", fetch: ithomeHotboard },
  { id: "juejin", name: "稀土掘金热榜", category: "tech", home: "https://juejin.cn/", fetch: juejinHotboard },
  { id: "nowcoder", name: "牛客热帖", category: "tech", home: "https://www.nowcoder.com/", fetch: nowcoderHotboard },
  { id: "freebuf", name: "FreeBuf 资讯", category: "tech", home: "https://www.freebuf.com/", fetch: freebufHotboard },
  { id: "ghxi", name: "果核剥壳资讯", category: "tech", home: "https://www.ghxi.com/", fetch: ghxiHotboard },
  { id: "wallstreetcn", name: "华尔街见闻热文", category: "finance", home: "https://wallstreetcn.com/", fetch: wallstreetcnHotboard },
  { id: "wallstreetcn-quick", name: "华尔街见闻快讯", category: "finance", home: "https://wallstreetcn.com/live/global", fetch: wallstreetcnQuickHotboard },
  { id: "cls-hot", name: "财联社热门榜", category: "finance", home: "https://www.cls.cn/", fetch: clsHotHotboard },
  { id: "xueqiu-hotstock", name: "雪球热股榜", category: "finance", home: "https://xueqiu.com/hq", fetch: xueqiuHotstockHotboard },
  { id: "gelonghui", name: "格隆汇资讯", category: "finance", home: "https://www.gelonghui.com/", fetch: gelonghuiHotboard },
  { id: "fastbull-flash", name: "法布财经快讯", category: "finance", home: "https://www.fastbull.com/", fetch: fastbullFlashHotboard },
  { id: "jin10", name: "金十数据快讯", category: "finance", home: "https://www.jin10.com/", fetch: jin10Hotboard },
  { id: "mktnews-flash", name: "MKTNews 快讯", category: "finance", home: "https://mktnews.net/", fetch: mktnewsFlashHotboard },
  { id: "v2ex-share", name: "V2EX 分享热帖", category: "tech", home: "https://www.v2ex.com/", fetch: v2exShareHotboard },
  { id: "36kr-hot", name: "36氪人气榜", category: "tech", home: "https://www.36kr.com/", fetch: kr36Hotboard },
  { id: "coolapk", name: "酷安热榜", category: "tech", home: "https://www.coolapk.com/", fetch: coolapkHotboard },
  { id: "pcbeta-windows11", name: "远景论坛 Win11", category: "tech", home: "https://bbs.pcbeta.com/", fetch: pcbetaWindows11Hotboard },
  { id: "solidot", name: "Solidot 资讯", category: "tech", home: "https://www.solidot.org/", fetch: solidotHotboard },
  { id: "hackernews", name: "Hacker News 热榜", category: "tech", home: "https://news.ycombinator.com/", fetch: hackernewsHotboard },
  { id: "producthunt", name: "Product Hunt 每日榜", category: "tech", home: "https://www.producthunt.com/", fetch: producthuntHotboard },
  { id: "github-trending-today", name: "GitHub Trending（今日）", category: "tech", home: "https://github.com/trending", fetch: githubTrendingTodayHotboard },
  { id: "sspai", name: "少数派热文", category: "tech", home: "https://sspai.com/", fetch: sspaiHotboard },
  { id: "aihot", name: "AIHOT 资讯", category: "tech", home: "https://aihot.cn/", fetch: aihotHotboard },
  { id: "linuxdo", name: "LINUX DO 热帖", category: "tech", home: "https://linux.do/", fetch: linuxdoHotboard },
  { id: "zaobao", name: "联合早报（今热闻）", category: "world", home: "https://www.zaobao.com.sg/", fetch: zaobaoHotboard },
  { id: "sputniknewscn", name: "卫星通讯社中文", category: "world", home: "https://cn.sputniknews.ru/", fetch: sputniknewscnHotboard },
  { id: "cankaoxiaoxi", name: "参考消息资讯", category: "world", home: "http://www.cankaoxiaoxi.com/", fetch: cankaoxiaoxiHotboard },
  { id: "kaopu", name: "靠谱新闻", category: "world", home: "https://www.kaopu.news/", fetch: kaopuHotboard },
  { id: "steam", name: "Steam 在线榜", category: "world", home: "https://store.steampowered.com/charts/mostplayed", fetch: steamHotboard },
] satisfies ReadonlyArray<Omit<HotboardSource, "domain">>;

/**
 * 网文平台策略族（扫榜数据源，Openwrite 扫榜方法论的对齐实现）：
 * 每平台一个采集策略文件，输出原榜排名 + 平台核心指标（meta）。
 * 采集受阻的板（黑岩登录态）标 failed 跳过，不阻塞其他板。
 */
export const FICTION_SOURCES: ReadonlyArray<HotboardSource> = [
  /* ── 长篇 ── */
  { id: "fanqie-fiction", name: "番茄小说·热门榜", category: "fiction", domain: "fiction", home: "https://fanqienovel.com/rank", fetch: fanqieFictionBoard },
  { id: "fanqie-fiction-black", name: "番茄小说·黑马榜", category: "fiction", domain: "fiction", home: "https://fanqienovel.com/rank", fetch: fanqieFictionBlackBoard },
  { id: "qidian-fiction-yuepiao", name: "起点中文网·月票榜", category: "fiction", domain: "fiction", home: "https://www.qidian.com/rank/", fetch: qidianFictionBoard("yuepiao") },
  { id: "qidian-fiction-hotsales", name: "起点中文网·畅销榜", category: "fiction", domain: "fiction", home: "https://www.qidian.com/rank/", fetch: qidianFictionBoard("hotsales") },
  { id: "qidian-fiction-sign", name: "起点中文网·签约作者新书榜", category: "fiction", domain: "fiction", home: "https://www.qidian.com/rank/", fetch: qidianFictionBoard("sign") },
  { id: "qidian-fiction-newbook", name: "起点中文网·公众作者新书榜", category: "fiction", domain: "fiction", home: "https://www.qidian.com/rank/", fetch: qidianFictionBoard("newbook") },
  { id: "qimao-fiction-boy", name: "七猫小说·男生大热榜", category: "fiction", domain: "fiction", home: "https://www.qimao.com/paihang", fetch: qimaoFictionBoard("boy") },
  { id: "qimao-fiction-girl", name: "七猫小说·女生大热榜", category: "fiction", domain: "fiction", home: "https://www.qimao.com/paihang", fetch: qimaoFictionBoard("girl") },
  { id: "jjwxc-fiction", name: "晋江文学城·收入金榜", category: "fiction", domain: "fiction", home: "https://www.jjwxc.net/topten.php?orderstr=12&t=0", fetch: jjwxcFictionBoard },
  /* ── 短篇 ── */
  { id: "dianzhong-short", name: "点众短篇·书库", category: "fiction", domain: "fiction", home: "https://www.ishugui.com/browse", fetch: dianzhongShortBoard },
  { id: "heiyan-short", name: "黑岩短篇·书库", category: "fiction", domain: "fiction", home: "https://manage.zhangwenpindu.cn/books/booklist", fetch: heiyanShortBoard },
];

/** 全量平台注册表：网文族在前（分类第一位），新闻族 domain 统一补 news。 */
export const HOTBOARD_SOURCES: ReadonlyArray<HotboardSource> = [
  ...FICTION_SOURCES,
  ...NEWS_SOURCES.map((source) => ({ ...source, domain: "news" as const })),
];

export function isHotboardCategoryId(value: string): value is HotboardCategoryId {
  return HOTBOARD_CATEGORIES.some((category) => category.id === value);
}

export function getHotboardSource(id: string): HotboardSource | undefined {
  return HOTBOARD_SOURCES.find((source) => source.id === id);
}
