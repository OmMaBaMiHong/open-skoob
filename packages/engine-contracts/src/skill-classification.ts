/** Creative format, commercial scene and method purpose are independent dimensions. */
export const SKILL_CREATION_DOMAINS = ["novel", "screenplay", "short_drama", "motion_comic", "interactive_fiction", "general"] as const;
export type SkillCreationDomain = typeof SKILL_CREATION_DOMAINS[number];
export const SKILL_CREATION_DOMAIN_LABELS: Readonly<Record<SkillCreationDomain, string>> = {
  novel: "小说", screenplay: "剧本", short_drama: "短剧", motion_comic: "漫剧", interactive_fiction: "互动叙事", general: "通用",
};
export const SKILL_APPLICATION_SCENES = ["self_media", "ecommerce", "advertising", "game", "mv", "creation_assist"] as const;
export type SkillApplicationScene = typeof SKILL_APPLICATION_SCENES[number];
export const SKILL_APPLICATION_SCENE_LABELS: Readonly<Record<SkillApplicationScene, string>> = {
  self_media: "自媒体", ecommerce: "电商", advertising: "广告", game: "游戏", mv: "MV", creation_assist: "创作辅助",
};
/** Target media supported by the method. This is independent of preview media
 * and does not advertise execution support in the current host. */
export const SKILL_OUTPUT_MODALITIES = ["text", "image", "video", "audio"] as const;
export type SkillOutputModality = typeof SKILL_OUTPUT_MODALITIES[number];
export const SKILL_OUTPUT_MODALITY_LABELS: Readonly<Record<SkillOutputModality, string>> = {
  text: "文本", image: "图片", video: "视频", audio: "音频",
};
/** Object-store references are persisted; signed URLs are resolved only when reading. */
export interface SkillPreviewMedia {
  readonly type: "image" | "video";
  readonly objectKey?: string;
  readonly url?: string;
  readonly width?: number;
  readonly height?: number;
  readonly posterKey?: string;
  readonly posterUrl?: string;
}
export interface SkillPresentation {
  readonly coverWidth?: number;
  readonly coverHeight?: number;
  readonly media?: readonly SkillPreviewMedia[];
  readonly attribution?: { readonly label: string; readonly url?: string };
}
export interface SkillClassification {
  readonly creationDomains?: readonly SkillCreationDomain[];
  readonly applicationScenes?: readonly SkillApplicationScene[];
  readonly outputModalities?: readonly SkillOutputModality[];
}
/** An unclassified record stays unclassified; its title is never used to infer a domain. */
export function skillAppliesToDomain(skill: SkillClassification, domain: SkillCreationDomain): boolean {
  return Boolean(skill.creationDomains?.includes(domain) || skill.creationDomains?.includes("general"));
}

/** General creative applicability does not imply support for every media type. */
export function skillAppliesToOutput(skill: SkillClassification, output: SkillOutputModality): boolean {
  return Boolean(skill.outputModalities?.includes(output));
}
