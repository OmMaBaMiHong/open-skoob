import { Type, type Static } from "@sinclair/typebox";
import { generalTextResult, type GeneralCapability } from "./tools.js";

export const GeneralServicePreviewSchemas = {
  workspace_start_preview: Type.Object({ workspaceId: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" }), expectedRevision: Type.Integer({ minimum: 1 }),
    command: Type.String({ minLength: 1, maxLength: 16000 }), port: Type.Integer({ minimum: 1, maximum: 65535 }),
    entryPath: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })) }, { additionalProperties: false }),
  workspace_preview_status: Type.Object({ serviceId: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" }) }, { additionalProperties: false }),
  workspace_stop_preview: Type.Object({ serviceId: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" }) }, { additionalProperties: false }),
};
export type GeneralServicePreviewTool = keyof typeof GeneralServicePreviewSchemas;
export type GeneralServicePreviewInput<N extends GeneralServicePreviewTool> = Static<(typeof GeneralServicePreviewSchemas)[N]>;
const descriptions: Record<GeneralServicePreviewTool, string> = {
  workspace_start_preview: "从当前已保存代码版本建立独立副本并启动网页服务。提供启动命令、监听端口和入口路径（默认/）；服务须监听127.0.0.1或0.0.0.0。代码副本无外网，依赖按workspace_exec规则安装。真正HTTP就绪后返回预览产物，不等待服务退出；服务最多运行600秒。原工作区可以继续修改，修改后启动新版本预览。等待就绪时不要重复启动。",
  workspace_preview_status: "读取本会话已登记网页服务的实际状态、源版本、错误及运行日志摘要。此工具不会重新启动旧服务。",
  workspace_stop_preview: "停止本会话已登记的网页服务，立即撤销访问并持久记录停止请求。进程仍在退出时返回stopping，不谎称已经退出；随后可查询状态和日志。",
};
export function createGeneralServicePreviewTools(port: {
  preflight: (name: GeneralServicePreviewTool, input: unknown) => Promise<void>;
  invoke: <N extends GeneralServicePreviewTool>(name: N, input: GeneralServicePreviewInput<N>, callId: string, signal?: AbortSignal) => Promise<unknown>;
}): GeneralCapability[] {
  return (Object.keys(GeneralServicePreviewSchemas) as GeneralServicePreviewTool[]).map(name => ({ available: true, replaySafe: true,
    effect: name === "workspace_start_preview" ? "workspace_exec" : name === "workspace_stop_preview" ? "private_write" : "read",
    preflight: input => port.preflight(name, input), tool: { name, label: name, description: descriptions[name], parameters: GeneralServicePreviewSchemas[name],
      execute: async (callId, input, signal) => generalTextResult(await port.invoke(name, input as GeneralServicePreviewInput<typeof name>, callId, signal)) },
  }));
}
