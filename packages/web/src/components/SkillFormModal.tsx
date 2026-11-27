import "../styles/skill-media.css";
import { SKILL_CREATION_DOMAINS, SKILL_CREATION_DOMAIN_LABELS, SKILL_APPLICATION_SCENES, SKILL_APPLICATION_SCENE_LABELS, SKILL_OUTPUT_MODALITIES, SKILL_OUTPUT_MODALITY_LABELS, type SkillOutputModality, type SkillCreationDomain, type SkillApplicationScene, type SkillPresentation } from "../../../engine-contracts/src/skill-classification";
import { SKILL_CATALOG_GROUPS, skillCatalogGroup, type SkillCatalogGroup } from "../../../engine-contracts/src/catalog-classification";
import { SKILL_GROUPS } from "../types/skills";
/**
 * SkillFormModal —— 技能新建/编辑弹层（智能体页技能区共用）。
 *
 * 表单字段与后端 POST/PUT /skills 的载荷一一对应：name/whenToUse/description/
 * triggers/body。编辑时 id 只读（改 id 等于另建一份）。
 * 「导入 .md」：解析 SKILL.md 的 frontmatter（name/description/whenToUse/triggers）
 * 与正文，灌进表单——上传文件只是省一次复制粘贴，不另走路由。
 */

import { useRef, useState } from "react";
import { Loader2, Upload, X } from "lucide-react";
import { createSkill, updateSkill, uploadCover, fetchSkills, type SkillInfo } from "../lib/api";
import { Button } from "./ui/Button";

export interface SkillFormValues {
  readonly id: string;
  readonly assetId?: string;
  readonly creationDomains?: readonly SkillCreationDomain[];
  readonly applicationScenes?: readonly SkillApplicationScene[];
  readonly outputModalities?: readonly SkillOutputModality[];
  readonly presentation?: SkillPresentation;
  readonly coverUrl?: string | null;
  readonly name: string;
  readonly whenToUse: string;
  readonly description: string;
  readonly triggers: string;      // 逗号分隔，表单态
  readonly body: string;
  readonly catalogGroup?: SkillCatalogGroup;
}

const EMPTY: SkillFormValues = { id: "", name: "", whenToUse: "", description: "", triggers: "", body: "" };

/** 从 SkillInfo（编辑入口）转表单初值。 */
export function skillToForm(s: SkillInfo): SkillFormValues {
  return {
    id: s.id, assetId: s.assetId, creationDomains: s.creationDomains, applicationScenes: s.applicationScenes, outputModalities: s.outputModalities, presentation: s.presentation, coverUrl: s.coverUrl, name: s.name, whenToUse: s.whenToUse ?? "",
    description: s.description ?? "", triggers: (s.triggers ?? []).join(", "),
    body: s.body ?? "", catalogGroup: skillCatalogGroup(s),
  };
}

/** 由名称生成 slug id（后端只认字母/数字/连字符；中文名回退时间戳 id）。 */
export function slugifySkillId(name: string): string {
  const base = name.trim().toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return base || `skill-${Date.now().toString(36)}`;
}

/**
 * 解析 SKILL.md：frontmatter 的 name/description/whenToUse/triggers + 正文。
 * 只认 `---` 包裹的平铺键值（与后端 serializeProjectSkill 的产出一致）。
 */
export function parseSkillMarkdown(raw: string): Partial<SkillFormValues> {
  const m = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!m) return { body: raw };
  const [, fm, body] = m;
  const pick = (key: string): unknown => {
    const line = fm.split("\n").find(value => value.startsWith(`${key}:`));
    if (!line) return undefined;
    const value = line.slice(key.length + 1).trim();
    try { return JSON.parse(value); } catch {
      if (value.startsWith("[") && value.endsWith("]")) return value.slice(1, -1).split(",").map(item => item.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
      return value;
    }
  };
  const text = (key: string) => { const value = pick(key); return typeof value === "string" ? value : ""; };
  const domains = pick("creationDomains"), scenes = pick("applicationScenes"), outputs = pick("outputModalities"), presentation = pick("presentation"), triggers = pick("triggers");
  return {
    name: text("name"), description: text("description"), whenToUse: text("whenToUse"),
    triggers: Array.isArray(triggers) ? triggers.filter(value => typeof value === "string").join(", ") : typeof triggers === "string" ? triggers : "", body: body.trim(),
    ...(SKILL_CATALOG_GROUPS.includes(text("catalogGroup") as SkillCatalogGroup) ? { catalogGroup: text("catalogGroup") as SkillCatalogGroup } : {}),
    ...(Array.isArray(domains) ? { creationDomains: domains.filter((value): value is SkillCreationDomain => SKILL_CREATION_DOMAINS.includes(value)) } : {}),
    ...(Array.isArray(scenes) ? { applicationScenes: scenes.filter((value): value is SkillApplicationScene => SKILL_APPLICATION_SCENES.includes(value)) } : {}),
    ...(Array.isArray(outputs) ? { outputModalities: outputs.filter((value): value is SkillOutputModality => SKILL_OUTPUT_MODALITIES.includes(value)) } : {}),
    ...(presentation && typeof presentation === "object" && !Array.isArray(presentation) ? { presentation: presentation as SkillPresentation } : {}),
  };
}

export function SkillFormModal({ initial, onClose, onSaved, defaultDomains, defaultScenes }: {
  readonly defaultDomains?: readonly SkillCreationDomain[];
  readonly defaultScenes?: readonly SkillApplicationScene[];
  /** 传了就是编辑（id 只读）；不传是新建。 */
  readonly initial?: SkillFormValues;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const editing = Boolean(initial?.id);
  const [v, setV] = useState<SkillFormValues>(initial ?? { ...EMPTY, creationDomains: defaultDomains ?? [], applicationScenes: defaultScenes ?? [] });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [cover, setCover] = useState<File | null>(null);
  const storedMedia = v.presentation?.media?.filter(media => media.objectKey || media.posterKey) ?? [];
  const externalImages = v.presentation?.media?.filter(media => media.type === "image" && !media.objectKey && !media.posterKey) ?? [];
  const externalVideo = v.presentation?.media?.find(media => media.type === "video" && !media.objectKey && !media.posterKey);

  const set = (patch: Partial<SkillFormValues>) => setV((prev) => ({ ...prev, ...patch }));

  const importMd = async (file: File) => {
    const parsed = parseSkillMarkdown(await file.text());
    set({
      ...parsed,
      id: v.id || (parsed.name ? slugifySkillId(parsed.name) : ""),
      name: v.name || parsed.name || "",
    });
  };

  const save = async () => {
    if (!v.name.trim()) { setError("名称必填。"); return; }
    if (!v.body.trim()) { setError("正文（SKILL.md 内容）必填。"); return; }
    if (!editing && ["builtin", "external", "source-team"].includes(v.catalogGroup ?? "other")) { setError("请选择实际用途分组；来源与小说母本沿用专用目录。"); return; }
    const id = (editing ? v.id : (v.id.trim() || slugifySkillId(v.name))).trim();
    setSaving(true);
    setError(null);
    try {
      const payload = {
        id,
        name: v.name.trim(),
        catalogGroup: v.catalogGroup,
        creationDomains: v.creationDomains ?? [],
        applicationScenes: v.applicationScenes ?? [],
        outputModalities: v.outputModalities ?? [],
        presentation: v.presentation && { ...v.presentation, media: v.presentation.media?.map(media => ({ ...media,
          ...(media.objectKey ? { url: undefined } : {}), ...(media.posterKey ? { posterUrl: undefined } : {}),
        })) },
        description: v.description.trim() || undefined,
        whenToUse: v.whenToUse.trim() || undefined,
        triggers: v.triggers.split(/[,，]/u).map((t) => t.trim()).filter(Boolean),
        body: v.body,
      };
      if (editing) await updateSkill(id, payload);
      else await createSkill(payload);
      if (cover) {
        const assetId = v.assetId ?? (await fetchSkills({ summary: true })).find(skill => skill.id === id)?.assetId;
        if (!assetId) throw new Error("技能已保存，封面尚未取得资产引用。请重新打开编辑补传封面。");
        await uploadCover("asset", assetId, cover);
      }
      onSaved();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="wb2-modal" onClick={onClose}>
      <div className="wb2-modal-box sfm-box" onClick={(e) => e.stopPropagation()}>
        <button className="wb2-modal-x" onClick={onClose}><X size={16} /></button>
        <h2 className="wb2-h2">{editing ? `编辑技能 · ${initial?.name || v.id}` : "新建技能"}</h2>
        <p className="wb2-lead">保存后自己可选用；发布后别人可以安装。安装只加入可用目录，正文与参考资料在任务需要时读取。</p>

        <div className="sfm-form">
          <label className="sfm-row">
            <span>名称 *</span>
            <input value={v.name} onChange={(e) => set({ name: e.target.value })}
              placeholder="如：武侠打斗写法" />
          </label>
          <label className="sfm-row">
            <span>ID</span>
            <input value={v.id} onChange={(e) => set({ id: e.target.value })} disabled={editing}
              placeholder={v.name ? slugifySkillId(v.name) : "留空按名称生成"} />
          </label>
          <label className="sfm-row">
            <span>用途分组</span>
            <select value={v.catalogGroup ?? "other"} onChange={(e) => set({ catalogGroup: e.target.value as SkillCatalogGroup })}>
              {SKILL_GROUPS.filter(g => !["source-team", "builtin", "external"].includes(g.id) || initial?.catalogGroup === g.id).map(g => <option key={g.id} value={g.id}>{g.label}</option>)}
            </select>
          </label>
          <div className="sfm-row"><span>适用创作类型</span><div className="sfm-multiselect">{SKILL_CREATION_DOMAINS.map(domain => <label key={domain}><input type="checkbox" checked={v.creationDomains?.includes(domain) ?? false} onChange={event => set({ creationDomains: event.currentTarget.checked ? [...(v.creationDomains ?? []), domain] : v.creationDomains?.filter(value => value !== domain) })} />{SKILL_CREATION_DOMAIN_LABELS[domain]}</label>)}</div><small>可多选；未选择时保留为未分类。</small></div>
          <div className="sfm-row"><span>业务场景</span><div className="sfm-multiselect">{SKILL_APPLICATION_SCENES.map(scene => <label key={scene}><input type="checkbox" checked={v.applicationScenes?.includes(scene) ?? false} onChange={event => set({ applicationScenes: event.currentTarget.checked ? [...(v.applicationScenes ?? []), scene] : v.applicationScenes?.filter(value => value !== scene) })} />{SKILL_APPLICATION_SCENE_LABELS[scene]}</label>)}</div></div>
          <div className="sfm-row"><span>适用输出</span><div className="sfm-multiselect">{SKILL_OUTPUT_MODALITIES.map(output => <label key={output}><input type="checkbox" checked={v.outputModalities?.includes(output) ?? false} onChange={event => set({ outputModalities: event.currentTarget.checked ? [...(v.outputModalities ?? []), output] : v.outputModalities?.filter(value => value !== output) })} />{SKILL_OUTPUT_MODALITY_LABELS[output]}</label>)}</div><small>按方法适用的目标媒介选择，可多选；案例封面不决定此项，未选保留未分类。</small></div>
          <label className="sfm-row">
            <span>何时使用</span>
            <input value={v.whenToUse} onChange={(e) => set({ whenToUse: e.target.value })}
              placeholder="什么场景该用它，一句话" />
          </label>
          <label className="sfm-row">
            <span>简介</span>
            <input value={v.description} onChange={(e) => set({ description: e.target.value })}
              placeholder="技能卡上展示的一句话" />
          </label>
          <label className="sfm-row">
            <span>触发词</span>
            <input value={v.triggers} onChange={(e) => set({ triggers: e.target.value })}
              placeholder="逗号分隔，如：打斗, 武侠, 招式" />
          </label>
          <label className="sfm-row">
            <span>正文 *</span>
            <textarea value={v.body} onChange={(e) => set({ body: e.target.value })} rows={12}
              placeholder="SKILL.md 的 Markdown 正文：写法规范、示例、禁忌…" />
          </label>
          <label className="sfm-row"><span>技能封面</span>{v.coverUrl && <img className="sfm-media-preview" src={v.coverUrl} alt="当前技能封面" />}<input aria-label="上传技能封面" type="file" accept="image/*" onChange={event => setCover(event.currentTarget.files?.[0] ?? null)} /><small>保存到同一数字资产的封面存储。</small></label>
          {!!storedMedia.length && <div className="sfm-row"><span>已保存的案例原件</span><div className="skill-detail-media">{storedMedia.map((media, index) => <figure key={`${media.objectKey ?? media.posterKey}:${index}`}>{media.type === "video" ? <video src={media.url} poster={media.posterUrl} controls playsInline preload="metadata" /> : <img src={media.url} alt={`已保存案例图片 ${index + 1}`} loading="lazy" />}<figcaption>已保存{media.type === "video" ? "视频" : "图片"} {index + 1} · 保留原件引用</figcaption></figure>)}</div><small>原件与已有封面引用单独保留，不将临时预览地址保存为外链。</small></div>}
          <label className="sfm-row"><span>案例视频外链</span><input aria-label="案例视频地址" placeholder="https://…（可选）" value={externalVideo?.url ?? ""} onChange={event => set({ presentation: { ...v.presentation, media: [...(v.presentation?.media?.filter(media => media !== externalVideo) ?? []), ...(event.currentTarget.value.trim() ? [{ ...externalVideo, type: "video" as const, url: event.currentTarget.value.trim() }] : [])] } })} /><small>此处仅编辑公开外链；已保存的视频原件保持原样。</small></label>
          <label className="sfm-row"><span>案例图片外链</span><textarea aria-label="案例图片地址" placeholder="每行一个公开图片地址（可选）" rows={3} value={externalImages.map(media => media.url ?? "").join("\n")} onChange={event => set({ presentation: { ...v.presentation, media: [...(v.presentation?.media?.filter(media => media.type !== "image" || media.objectKey || media.posterKey) ?? []), ...event.currentTarget.value.split("\n").map(value => value.trim()).filter(Boolean).map(url => externalImages.find(media => media.url === url) ?? ({ type: "image" as const, url }))] } })} /><small>新增或修改外链不会替换已保存的案例原件。</small></label>
          <div className="sfm-actions">
            <input ref={fileRef} type="file" accept=".md,.markdown,text/markdown" hidden
              onChange={(e) => { const f = e.target.files?.[0]; if (f) void importMd(f); e.target.value = ""; }} />
            <Button size="sm" onClick={() => fileRef.current?.click()}>
              <Upload size={13} /> 导入 .md 文件
            </Button>
            <span className="sfm-hint">导入会解析 frontmatter 与正文，填进上面的表单</span>
          </div>
          {error && <div className="sfm-error">{error}</div>}
        </div>

        <div className="sfm-foot">
          <Button variant="primary" size="sm" onClick={() => void save()} disabled={saving}>
            {saving ? <Loader2 size={13} className="spin" /> : null}
            {saving ? "保存中…" : editing ? "保存修改" : "创建技能"}
          </Button>
        </div>
      </div>
    </div>
  );
}
