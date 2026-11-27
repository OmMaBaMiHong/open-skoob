import { fetchRequestModel } from "./api";
import { buildAgentDirective } from "../types/experts";
import type { CreationMode, CreationStrategy } from "../types/creation-loop";
import type { WorkbenchMessageInput } from "./workbench-chat";
import { fetchGeneralSkills } from "./general-agent-api";
import { GeneralAgentDraft } from "./general-agent-draft";
import { attachmentBytes } from "./attachment-data";
import { readThinkingChoice } from "./model-choice";

/**
 * Preserve the existing homepage composer while submitting a durable general turn.
 *
 * 通用策略不绑定书的 creationMode，由智能体按任务选择长篇或短篇入口。
 * 短篇入口也不带 creationMode，沿用聊天里的短篇意图卡。
 */
export async function sendHomeAgent(draft: GeneralAgentDraft, input: WorkbenchMessageInput, mode: CreationMode | "short", strategy: CreationStrategy) {
  const pending = draft.getSnapshot().pending;
  if (pending) {
    return draft.send(pending);
  }
  const model = input.model ?? await fetchRequestModel();
  const ordinary = input.summoned.skills.filter(skill => !skill.sourceGraphId);
  const catalog = ordinary.length ? await fetchGeneralSkills() : [];
  const skills = ordinary.map(skill => {
    const candidates = catalog.filter(item => skill.assetId ? item.assetId === skill.assetId : item.id === skill.id || item.assetId === skill.id);
    if (candidates.length > 1) throw new Error(`所选技能「${skill.name}」存在同名资源，请重新选择具体版本`);
    const match = candidates[0];
    if (!match) throw new Error(`所选技能「${skill.name}」当前不可用，请检查订阅或移除后发送`);
    return { ...match, version: skill.version ?? match.version };
  });
  const capabilityRefs = input.summoned.caps.map(cap => cap.ref);
  for (const skill of input.summoned.skills.filter(skill => skill.sourceGraphId)) {
    if (!capabilityRefs.some(ref => ref.kind === "book-team" && ref.id === skill.sourceGraphId)) {
      capabilityRefs.push({ kind: "book-team", id: skill.sourceGraphId! });
    }
  }
  const directive = buildAgentDirective(input.summoned.agents);
  draft.setSelectionPresentation(input.summoned);
  draft.setText(directive ? `${directive}\n\n${input.text}` : input.text);
  for (const file of draft.getSnapshot().files) draft.removeFile(file.uploadId);
  if (input.files.length) {
    const files = input.files.map(file => new File([attachmentBytes(file.dataUrl)], file.filename, { type: file.mediaType }));
    draft.addFiles(files);
  }
  const thinking=readThinkingChoice() !== false;
  return draft.send({ model: { service: model.service, model: model.id },thinking,
    selectedSkillAssetIds: [...new Set([...skills.map(skill => skill.assetId),
      ...input.summoned.skills.filter(skill => skill.sourceGraphId && skill.assetId).map(skill => skill.assetId!)])], selectedSkillVersions: Object.fromEntries(skills.map(skill => [skill.assetId, skill.version])),
    selectedAgentAssetIds: [], capabilityRefs, creationMode: strategy === "coding" || mode === "short" ? undefined : mode, creationStrategy: strategy });
}
