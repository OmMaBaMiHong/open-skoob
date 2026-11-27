import "../styles/skill-media.css";
import { Fragment, useState } from "react";
import { Check, Plus, UserRound, Wrench } from "lucide-react";
import { fetchSkill, type SkillInfo } from "../lib/api";
import { SKILL_CREATION_DOMAIN_LABELS, SKILL_APPLICATION_SCENE_LABELS, SKILL_OUTPUT_MODALITY_LABELS } from "../../../engine-contracts/src/skill-classification";
import { skillMedia } from "./SkillMedia";
import { SkillCasePreview } from "./SkillCasePreview";
import { isWritingAdvisor } from "../types/skills";

const SKILL_SOURCE_LABEL: Readonly<Record<string, string>> = {
  builtin: "平台", project: "自建", external: "外部", db: "资产库",
};

/**
 * Skill detail shared by the Agent skill directory and the short-drama
 * production library. Production styling is scoped by `variant`; data, lazy
 * SKILL.md reads and install behavior stay with the same API contract.
 */
export function SkillDetail({ skill, installed, onToggle, onSummon, useLabel, variant = "agents" }: {
  skill: SkillInfo;
  installed: boolean;
  onToggle: () => void;
  onSummon?: () => void;
  useLabel?: string;
  variant?: "agents" | "production";
}) {
  const [showBody, setShowBody] = useState(false);
  const [body, setBody] = useState(skill.body);
  const [bodyLoading, setBodyLoading] = useState(false);
  const [bodyError, setBodyError] = useState("");
  async function toggleBody() {
    if (showBody) { setShowBody(false); return; }
    setShowBody(true);
    if (body !== undefined) return;
    setBodyLoading(true); setBodyError("");
    try { setBody((await fetchSkill(skill)).body ?? ""); }
    catch (error) { setBodyError(error instanceof Error ? error.message : "技能读取失败，请重试"); }
    finally { setBodyLoading(false); }
  }
  const facets: Array<[string, ReadonlyArray<string>]> = [
    ["触发词", skill.triggers ?? []],
    ["适用会话", skill.sessionKinds ?? []],
    ["提示词包", skill.promptPacks ?? []],
    ["工具提示", skill.toolHints ?? []],
    ["需要上下文", skill.contextNeeds ?? []],
  ].filter((facet): facet is [string, ReadonlyArray<string>] => facet[1].length > 0);

  const media = skillMedia(skill);
  const detailMedia = media.gallery.length ? media.gallery : media.image ? [{ type: "image" as const, url: media.image }] : [];
  if (variant === "production") return <div className="production-skill-detail">
    <SkillCasePreview skill={skill} />
    <div className="production-skill-detail__information">
      {skill.description && <section><h3>简介</h3><p>{skill.description}</p></section>}
      {Boolean(skill.creationDomains?.length || skill.applicationScenes?.length || skill.outputModalities?.length) && <section><h3>适用场景</h3><div className="production-skill-detail__tags">{skill.creationDomains?.map(value => <span key={`domain-${value}`}>{SKILL_CREATION_DOMAIN_LABELS[value]}</span>)}{skill.applicationScenes?.map(value => <span key={`scene-${value}`}>{SKILL_APPLICATION_SCENE_LABELS[value]}</span>)}{skill.outputModalities?.map(value => <span key={`output-${value}`}>{SKILL_OUTPUT_MODALITY_LABELS[value]}</span>)}</div></section>}
      {skill.whenToUse && skill.whenToUse !== skill.description && <section><h3>使用方法</h3><p>{skill.whenToUse}</p></section>}
      <section><button className="production-skill-detail__method-toggle" aria-expanded={showBody} onClick={() => void toggleBody()} disabled={bodyLoading}>{showBody ? "收起使用方法" : "查看使用方法"}</button>
        {showBody && (bodyLoading ? <p role="status">正在读取方法…</p> : bodyError ? <p role="alert">{bodyError}</p> : <pre className="production-skill-detail__method">{body || "此技能通过能力声明提供方法。"}</pre>)}
      </section>
      <details className="production-skill-detail__advanced"><summary>详细信息</summary><dl><dt>技能ID</dt><dd><code>{skill.id}</code></dd>{skill.version && <><dt>版本</dt><dd>v{skill.version}</dd></>}{skill.source && <><dt>来源</dt><dd>{SKILL_SOURCE_LABEL[skill.source] ?? skill.source}</dd></>}{facets.map(([label, values]) => <Fragment key={label}><dt>{label}</dt><dd>{values.join("、")}</dd></Fragment>)}</dl></details>
    </div>
  </div>;
  const content = <>
    {!!detailMedia.length && <div className="skill-detail-media">{detailMedia.filter(item => item.url).map((item, index) => <figure key={`${item.url}:${index}`}>{item.type === "video" ? <video src={item.url} poster={item.posterUrl} controls playsInline preload="metadata" /> : <img src={item.url} alt={`${skill.name}案例 ${index + 1}`} loading="lazy" />}</figure>)}{skill.presentation?.attribution && <small className="skill-detail-media__credit">{skill.presentation.attribution.url ? <a href={skill.presentation.attribution.url} target="_blank" rel="noreferrer">{skill.presentation.attribution.label}</a> : skill.presentation.attribution.label}</small>}</div>}
    <div className="skill-domain-tags">{skill.creationDomains?.map(value => <span key={`domain-${value}`}>{SKILL_CREATION_DOMAIN_LABELS[value]}</span>)}{skill.applicationScenes?.map(value => <span key={`scene-${value}`}>{SKILL_APPLICATION_SCENE_LABELS[value]}</span>)}{skill.outputModalities?.map(value => <span key={`output-${value}`}>{SKILL_OUTPUT_MODALITY_LABELS[value]}</span>)}</div>
    <div className="wb2-md-h">
      <span className="wb2-avatar is-lg is-skill">{isWritingAdvisor(skill) ? <UserRound size={20} /> : <Wrench size={20} />}</span>
      <div>
        <h2>{skill.name}</h2>
        <div className="wb2-md-from"><code>{skill.id}</code></div>
      </div>
    </div>
    <div className="wb2-md-tags">
      {isWritingAdvisor(skill) && <span className="wb2-tag">创作顾问</span>}
      {skill.source && <span className="wb2-tag is-flow">{SKILL_SOURCE_LABEL[skill.source] ?? skill.source}</span>}
      {installed && <span className="wb2-tag is-lead">已安装</span>}
      {skill.editable && <span className="wb2-tag is-lvl">可编辑</span>}
    </div>
    <p className="wb2-md-bio">{isWritingAdvisor(skill) ? "在输入框选择智能体即可使用；方法正文与参考资料按需读取。" : "安装后进入可用目录；在输入框加号或 / 选用，正文与参考资料按需读取。"}</p>
    {onSummon && <button type="button" className="wb2-summon" onClick={onSummon}><UserRound size={14} /> {useLabel ?? (isWritingAdvisor(skill) ? "选用智能体" : "选用技能")}</button>}
    {!isWritingAdvisor(skill) && <button type="button" className={`wb2-summon${installed || onSummon ? " is-off" : ""}`} onClick={onToggle}>
      {installed ? <><Check size={14} /> 已安装 · 点击卸载</> : <><Plus size={14} /> 安装到可用目录</>}
    </button>}
    {skill.whenToUse && <div className="wb2-md-behavior">什么时候用：{skill.whenToUse}</div>}
    {skill.description && <p className="wb2-md-bio">{skill.description}</p>}
    {facets.length > 0 && <dl className="wb2-md-facets">
      {facets.map(([label, values]) => <div key={label}>
        <dt>{label}</dt>
        <dd className="wb2-md-chips">{values.map((value) => <span key={value} className="wb2-tag">{value}</span>)}</dd>
      </div>)}
    </dl>}
    <div className="wb2-md-body">
      <button type="button" className="wb2-md-toggle" onClick={() => void toggleBody()} disabled={bodyLoading}>
        {showBody ? "收起" : "查看"} SKILL.md 规范全文
        {skill.path && <code>{skill.path}</code>}
      </button>
      {showBody && (bodyLoading ? <p role="status">正在读取规范…</p> : bodyError ? <p role="alert">{bodyError}</p> : <pre className="wb2-md-pre">{body || "此技能通过能力声明提供规则。"}</pre>)}
    </div>
  </>;

  return content;
}
