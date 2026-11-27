import { Type, type Static } from "@sinclair/typebox";
import type { StoredGeneralArtifact } from "../../db/general-agent-store.js";
import { generalTextResult, type GeneralCapability } from "./tools.js";

const Workspace = { workspaceId: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" }) };
const Path = Type.String({ minLength: 1, maxLength: 512 });
const Revision = Type.Integer({ minimum: 1 });
const Hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const Write = { ...Workspace, expectedRevision: Revision, path: Path, expectedHash: Type.Union([Hash, Type.Null()]) };
const Ref = Type.Object({ kind: Type.Union([Type.Literal("attachment"), Type.Literal("artifact")]), id: Type.String({ minLength: 1, maxLength: 256 }), revision: Revision }, { additionalProperties: false });
export const GeneralWorkspaceSchemas = {
  workspace_list: Type.Object({}, { additionalProperties: false }),
  workspace_read: Type.Object({ ...Workspace, path: Path, revision: Type.Optional(Revision), cursor: Type.Optional(Type.Integer({ minimum: 0 })), maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 24000 })) }, { additionalProperties: false }),
  workspace_write: Type.Object({ ...Write, content: Type.String({ maxLength: 1_000_000 }) }, { additionalProperties: false }),
  workspace_patch: Type.Object({ ...Write, expectedHash: Hash, oldText: Type.String({ minLength: 1, maxLength: 1_000_000 }), newText: Type.String({ maxLength: 1_000_000 }) }, { additionalProperties: false }),
  workspace_import: Type.Object({ ...Write, source: Ref, format: Type.Union([Type.Literal("text"), Type.Literal("original")]) }, { additionalProperties: false }),
  workspace_exec: Type.Object({ ...Workspace, expectedRevision: Revision, command: Type.String({ minLength: 1, maxLength: 16000 }), timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 600000 })) }, { additionalProperties: false }),
  workspace_lsp: Type.Object({ ...Workspace, expectedRevision: Revision,
    action: Type.Union(["status", "diagnostics", "hover", "definition", "references", "symbols", "rename", "code_actions"].map(value => Type.Literal(value))),
    path: Type.Optional(Path), line: Type.Optional(Type.Integer({ minimum: 0 })), character: Type.Optional(Type.Integer({ minimum: 0 })),
    endLine: Type.Optional(Type.Integer({ minimum: 0 })), endCharacter: Type.Optional(Type.Integer({ minimum: 0 })),
    query: Type.Optional(Type.String({ maxLength: 1000 })), newName: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    apply: Type.Optional(Type.Boolean()), actionId: Type.Optional(Hash) }, { additionalProperties: false }),
  workspace_restore: Type.Object({ ...Workspace, expectedRevision: Revision, sourceRevision: Revision }, { additionalProperties: false }),
  workspace_recover: Type.Object({ ...Workspace, expectedRevision: Revision }, { additionalProperties: false }),
};
export type GeneralWorkspaceTool = keyof typeof GeneralWorkspaceSchemas;
export type GeneralWorkspaceInput<N extends GeneralWorkspaceTool> = Static<(typeof GeneralWorkspaceSchemas)[N]>;
const descriptions: Record<GeneralWorkspaceTool, string> = {
  workspace_list: "列出当前会话代码工作区、版本、文件路径与hash。首次为空；无需用户提供宿主路径。",
  workspace_read: "分页读取指定工作区版本中的UTF-8文件，返回hash和nextCursor。二进制材料用相应图片或附件工具。",
  workspace_write: "创建或写入代码文件，返回可打开的文件产物。必须传当前工作区版本和文件hash；新文件expectedHash为null。冲突时先重读，不能覆盖他人更新。",
  workspace_patch: "精确替换UTF-8文件中唯一一处原文。提供当前工作区版本及文件hash；原文匹配不唯一或版本变化时拒绝修改。",
  workspace_import: "把本会话授权附件或产物复制到代码工作区。小说/PDF/DOCX使用text获取解析后的UTF-8正文；图片等二进制使用original。原件保留。",
  workspace_exec: "在隔离工作区真实运行Python、Node/TypeScript或Shell。代码无网络；Node依赖写根目录package.json，Python依赖写requirements.txt（包名、版本范围、extras和环境条件）。缺少对应package-lock.json或requirements.lock时runner用隔离npm/pip自动解析、保存带hash的完整锁文件；已有锁保持固定版本，不匹配时先修复。只从npm/PyPI官方源获取校验过的归档并离线安装。Python支持兼容wheel及源码包：隔离pip准备运行/构建依赖，源码在无网络执行容器中构建，原运行依赖锁的版本/hash保持固定。npm安装脚本在同一受限代码容器内执行，遵守项目ignore-scripts及allowScripts；提供C/C++编译器、make和本机Node头文件以构建原生模块。失败先读取真实错误。返回持久编号，后台完成后在原会话返回日志与输出文件。stdout/stderr合计上限64MiB，超限停止并保留部分日志。等待期间不得重复发起相同命令。",
  workspace_restore: "从指定历史工作区版本恢复文件，创建新版本并保留历史；需要当前版本，运行期间不可恢复。",
  workspace_lsp: "在现有隔离代码工作区运行语言服务，返回持久任务编号和真实执行回执。status显示镜像预装服务器及语言；不自动安装语言服务器。支持diagnostics、hover、definition、references、symbols（query可查工作区符号）、rename、code_actions；status之外必传path，位置操作必传从0开始的line/character（UTF-16）。rename需newName；默认仅预览，apply=true才改文件。code_actions先预览，再传返回的actionId与apply=true应用文本编辑；服务器命令和创建/移动/删除文件操作会明确拒绝。修改沿用版本校验、持久快照和文件产物。每次请求冷启动服务器，等待期间不要重复请求；无诊断回执或超时不会报告检查通过。",
  workspace_recover: "执行节点更换或工作区丢失时，从本会话已校验的持久快照恢复到当前配置的节点，保留文件版本，不重新运行旧命令。先list取得已保存版本；有未完成或结果待核实的旧任务时不能迁移。",
};
export function createGeneralWorkspaceTools(port: {
  invoke: <N extends GeneralWorkspaceTool>(name: N, input: GeneralWorkspaceInput<N>, callId: string, signal?: AbortSignal) => Promise<unknown>;
  preflight: (name: GeneralWorkspaceTool, input: unknown) => Promise<void>;
  artifacts: (callId: string) => Promise<StoredGeneralArtifact[]>;
}): GeneralCapability[] {
  return (Object.keys(GeneralWorkspaceSchemas) as GeneralWorkspaceTool[]).map(name => ({
    available: true, effect: ["workspace_exec", "workspace_lsp"].includes(name) ? "workspace_exec" : ["workspace_list", "workspace_read"].includes(name) ? "read" : "private_write",
    replaySafe: true, preflight: input => port.preflight(name, input), artifacts: port.artifacts,
    tool: { name, label: name, description: descriptions[name], parameters: GeneralWorkspaceSchemas[name],
      execute: async (callId, input, signal) => generalTextResult(await port.invoke(name, input as GeneralWorkspaceInput<typeof name>, callId, signal)) },
  }));
}
