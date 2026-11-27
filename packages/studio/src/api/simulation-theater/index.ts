/**
 * simulation-theater —— 仿真剧场后端模块。
 *
 * 群聊全部存 PG（chat_session / chat_message）：仿真自动群由 pushSimulationRound 写入，
 * 自建群 / 私聊 / 导演发言 / 角色回话由本模块路由写入——一条存储路径。
 * 本模块另负责让自建群里的角色按画像开口（剧场唯一新增的生成链路）。
 */
export { registerSimulationTheaterRoutes } from "./routes.js";
export { loadCast, pickCast, type CastMember } from "./cast.js";
export { selectRepliers, type DispatchInput, type DispatchPick } from "./dispatcher.js";
export { generateGroupReplies, type ReplyRequest, type GeneratedReply } from "./chat.js";
export { importLegacyTheaterStore, legacyTheaterStorePath } from "./legacy-import.js";
