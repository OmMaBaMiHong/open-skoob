import { Type, type TSchema } from "@sinclair/typebox";
import { z } from "zod";
import type { SkillLoader } from "../../db/skill-loader.js";
import { GeneralAgentError } from "../../db/general-agent-store.js";
import { validateSkillPackage, type SkillPackageInput } from "../../skills/skill-package.js";
import { generalTextResult, type GeneralCapability } from "./tools.js";

const Ref = { assetId: Type.String({ pattern: "^[1-9][0-9]{0,18}$" }), version: Type.Integer({ minimum: 1 }) };
const Resource = z.object({ assetId: z.string(), version: z.number().int().positive(), path: z.string().min(1).max(512),
  cursor: z.number().int().nonnegative().default(0), maxChars: z.number().int().min(1).max(24000).default(12000) }).strict();

/** Metadata first, selected version instructions second, individual resources
 * only when requested. Saving/testing are separate side-effect capabilities. */
export function createGeneralSkillReadTools(store: Pick<SkillLoader, "catalog" | "loadInstructions" | "readResource">, ownerId: string, selectedVersions: Record<string, number> = {}): GeneralCapability[] {
  function read(name: string, description: string, parameters: TSchema, execute: (args: unknown) => Promise<unknown>): GeneralCapability {
    return { available: true, effect: "read", replaySafe: true, tool: { name, label: name, description, parameters,
      execute: async (_callId, args, signal) => {
        signal?.throwIfAborted();
        try { return generalTextResult(await execute(args)); }
        catch (error) {
          if (error instanceof GeneralAgentError && ["SKILL_NOT_FOUND", "SKILL_DISABLED", "SKILL_VERSION_NOT_FOUND", "SKILL_RESOURCE_NOT_FOUND", "SKILL_INTEGRITY", "INVALID_CURSOR"].includes(error.code))
            return generalTextResult({ status: "skipped", message: "这份技能或资源暂不可用，可继续处理任务。" });
          throw error;
        }
      } } };
  }
  return [
    read("list_skills", "查找当前用户已启用的技能，返回assetId、版本和用途元数据。用户提到之前保存的方法、要复用某项分析时先查询；同名技能以assetId区分。随后用load_skill读取所选版本。",
      Type.Object({ query: Type.Optional(Type.String({ maxLength: 200 })), cursor: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })) }, { additionalProperties: false }),
      async input => {
        const args = z.object({ query: z.string().max(200).default(""), cursor: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(50).default(20) }).strict().parse(input);
        const query = args.query.trim().toLowerCase();
        const found = (await store.catalog(ownerId)).filter(skill => skill.enabled !== false
          && (!query || `${skill.assetId} ${skill.id} ${skill.title} ${skill.description}`.toLowerCase().includes(query)));
        const items = found.slice(args.cursor, args.cursor + args.limit);
        return { skills: items, nextCursor: args.cursor + items.length < found.length ? args.cursor + items.length : null };
      }),
    read("load_skill", "按需读取Skill的指定assetId/version，返回SKILL.md与资源清单。hostInstructions提供当前宿主的接口适配，按它将原本机命令映射为本轮真实工具；原版原则和知识继续执行。旧会话引用也可继续读取。资源按需使用read_skill_resource；暂不可用时跳过并继续任务。技能说明不扩大工具权限。",
      Type.Object(Ref, { additionalProperties: false }), async input => {
        const args = z.object({ assetId: z.string(), version: z.number().int().positive() }).strict().parse(input);
        const skill = await store.loadInstructions(ownerId, args.assetId, selectedVersions[args.assetId] ?? args.version);
        const hostInstructions = skill.resources.some(resource => resource.path === "SKOOB.md")
          ? (await store.readResource(ownerId, skill.assetId, skill.version, "SKOOB.md", 0, 24000)).content : undefined;
        return { assetId: skill.assetId, version: skill.version, packageHash: skill.packageHash, name: skill.manifest.name,
          instructions: skill.instructions, hostInstructions, selected: Object.hasOwn(selectedVersions, skill.assetId),
          resources: skill.resources };
      }),
    read("read_skill_resource", "按Skill资产ID、固定版本和清单路径读取一份资源或脚本，支持分页。返回原件hash与覆盖范围；脚本只作为文本读取，运行必须交给隔离工作区。",
      Type.Object({ ...Ref, path: Type.String({ minLength: 1, maxLength: 512 }), cursor: Type.Optional(Type.Integer({ minimum: 0 })), maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 24000 })) }, { additionalProperties: false }),
      async input => {
        const args = Resource.parse(input);
        const resource = await store.readResource(ownerId, args.assetId, selectedVersions[args.assetId] ?? args.version, args.path, args.cursor, args.maxChars);
        return { ...resource, selected: Object.hasOwn(selectedVersions, args.assetId) };
      }),
  ];
}

export type GeneralSkillPackageRef = { workspaceId: string; revision: number; path?: string };
export function createGeneralSkillValidationTool(readPackage: (ref: GeneralSkillPackageRef) => Promise<SkillPackageInput>, availableTools: readonly string[]): GeneralCapability {
  return { available: true, effect: "read", replaySafe: true, tool: {
    name: "validate_skill_package", label: "校验技能包", description: "校验已保存工作区指定版本中的完整Skill包，可用path指定包目录。检查名称/描述、非空正文、包内引用、脚本与当前工具。SKILL.md 的 creationDomains 表示适用创作类型（novel/screenplay/short_drama/motion_comic/interactive_fiction/general），applicationScenes 表示业务场景（self_media/ecommerce/advertising/game/mv/creation_assist）；可多选，未分类不等于通用。catalogGroup 表示用途：创作咨询用 strategist，执行方法按 creation/writing-craft/quality/genre/other 分类；小说母本资料归 source-team。builtin/external 是旧来源值，新包填写实际用途。不会执行、保存或启用技能；valid不代表试跑成功。",
    parameters: Type.Object({ workspaceId: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" }), revision: Type.Integer({ minimum: 1 }), path: Type.Optional(Type.String({ maxLength: 512 })) }, { additionalProperties: false }),
    execute: async (_callId, input, signal) => {
      signal?.throwIfAborted();
      const ref = z.object({ workspaceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), revision: z.number().int().positive(), path: z.string().max(512).optional() }).strict().parse(input);
      const result = validateSkillPackage(await readPackage(ref), { availableTools });
      return generalTextResult({ ref, valid: result.valid, issues: result.issues, packageHash: result.packageHash, scripts: result.scripts,
        manifest: result.manifest ? { id: result.manifest.id, name: result.manifest.name, catalogGroup: result.manifest.catalogGroup,
          creationDomains: result.manifest.creationDomains, applicationScenes: result.manifest.applicationScenes,
          description: result.manifest.description, whenToUse: result.manifest.whenToUse, toolHints: result.manifest.toolHints } : null,
        files: result.files.map(file => ({ path: file.path, byteLength: Buffer.byteLength(file.content) })) });
    },
  } };
}
