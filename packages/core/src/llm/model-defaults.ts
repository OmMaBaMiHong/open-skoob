/**
 * 未知模型的统一兜底参数 —— 所有模型共用的「父类模板」。
 *
 * 模型卡（providers bank + legacy-cards）是「子类改写」：查到卡用卡的值，
 * 查不到卡一律落到这里的统一默认，不再各自散落硬编码。旧兜底 128K 是给
 * 上一代模型定的，当前主力（deepseek-v4-flash、gemini-3.8-flash、nemotron
 * 系）真实窗口全是 100 万级，假限制接连误拦长篇链路（deepseek 事故见
 * legacy-cards.ts 文件头；gemini-3.8-flash 同款，2026-10-05 实测 122K 输入
 * 被 128K 拦死）。上游 /models 探针不携带窗口数据，指望不了实时元数据。
 *
 * 默认取 1,048,576（100 万档）= 中转站在售模型的主流窗口。真比这小的模型
 * 属于「个别不一样」，加模型卡覆盖；超窗时上游的拒绝会原样透出，不在本地
 * 替模型编造限制。
 */
export const UNIFIED_CONTEXT_WINDOW_TOKENS = 1_048_576;
