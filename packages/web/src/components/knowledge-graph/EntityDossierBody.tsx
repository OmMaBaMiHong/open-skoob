/**
 * 实体结构化档案渲染体 —— EntityDossierModal（侧边栏「详情→」）与图谱节点
 * 点击卡的共用渲染层。数据源：/deconstructions/:slug/entities/:entityId/dossier
 * （概要/要点/别名/组织架构树/字段表/关系表/出场章节）。
 *
 * 从 EntityDossierModal 抽出：模态壳归 Modal，渲染体归这里——图谱节点点击、
 * 悬停信息卡与侧边栏详情共用同一份渲染，保证"同一实体同一档案"。
 */
import { Fragment, useState } from "react";
import type { EntityDossier, EntityDossierNode, EntityDossierRelation } from "../../lib/api";
import "../EntityDossierModal.css";

const POLARITY: Record<string, string> = { friendly: "友", hostile: "敌", neutral: "中" };
const DIRECTION: Record<EntityDossierRelation["direction"], string> = { outgoing: "→", incoming: "←", mutual: "↔" };

export function EntityDossierBody({ data, onOpenEntity, regen }: {
  readonly data: EntityDossier;
  /** 点关系对象/架构节点时回调（页面可用来跳转，可选）。 */
  readonly onOpenEntity?: (id: string, name: string) => void;
  /** 档案「AI 补全」按钮插槽（父层传 ProfileRegenButton；缺省不显示）。 */
  readonly regen?: React.ReactNode;
}) {
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [chaptersExpanded, setChaptersExpanded] = useState(false);
  const [expandedTiers, setExpandedTiers] = useState<ReadonlySet<string>>(new Set());
  const TIER_LIMIT = 40;

  const tierRow = (tier: { label: string; nodes: EntityDossierNode[] }) => {
    const all = expandedTiers.has(tier.label), shown = all ? tier.nodes : tier.nodes.slice(0, TIER_LIMIT);
    return <div className="ed-tier" key={tier.label}>
      <div className="ed-tier-label">{tier.label}<span>{tier.nodes.length}</span></div>
      <div className="ed-tier-nodes">{shown.map((node) => (
        <button type="button" key={node.id} className="ed-node" aria-label={`查看${node.name}档案`} title={node.summary || undefined}
          onClick={() => onOpenEntity?.(node.id, node.name)}>
          <span className="ed-node-name">{node.name}</span><span className="ed-node-kind">{node.kind}</span>
        </button>
      ))}
        {tier.nodes.length > TIER_LIMIT && !all && <button type="button" className="ed-more" onClick={() => setExpandedTiers((prev) => new Set([...prev, tier.label]))}>展开其余 {tier.nodes.length - TIER_LIMIT} 个</button>}
      </div>
    </div>;
  };

  return <div className="entity-dossier-body">
    {(data.summary || data.highlights?.length > 0 || data.aliases.length > 0 || (data.plotWeight != null && data.plotWeight > 0) || regen) && <div className="ed-head">
      {data.plotWeight != null && data.plotWeight > 0 && <p className="ed-weight">剧情权重 {data.plotWeight}<span className="entity-dossier-muted">（戏份与影响力综合，满分 100）</span></p>}
      {data.summary && <p className="ed-summary">{data.summary}</p>}
      {!data.summary && data.highlights?.length > 0 && <ul className="ed-highlights" aria-label="要点">{data.highlights.map((text, i) => <li key={i}>{text}</li>)}</ul>}
      {data.aliases.length > 0 && <p className="entity-dossier-muted">别名：{data.aliases.join("、")}</p>}
      {regen && <div className="ed-regen">{regen}</div>}
    </div>}

    {data.structure && <section className="ed-structure" aria-label={data.structure.title}>
      <h3>{data.structure.title}</h3>
      <div className="ed-chart">
        {data.structure.above.map(tierRow)}
        {data.structure.above.length > 0 && <div className="ed-link" aria-hidden />}
        <div className="ed-root"><span className="ed-node-name">{data.name}</span><span className="ed-node-kind">{data.kind}</span></div>
        {data.structure.below.length > 0 && <div className="ed-link" aria-hidden />}
        {data.structure.below.map(tierRow)}
      </div>
    </section>}

    {data.sections.map((section) => <section key={section.title}>
      <h3>{section.title}</h3>
      <table className="ed-table ed-fields"><tbody>{section.fields.map((f, i) => <tr key={`${f.label}:${i}`}><th>{f.label}</th><td>{f.value}</td></tr>)}</tbody></table>
    </section>)}

    {data.relations.length > 0 && <section>
      <h3>关系 <span className="entity-dossier-muted">{data.relations.length}</span></h3>
      <table className="ed-table ed-relations">
        <thead><tr><th>关系</th><th>对象</th><th>书里的说法</th><th>依据</th></tr></thead>
        <tbody>{data.relations.map((row) => {
          const key = `${row.id}:${row.category}`; const detail = openRow === key;
          return <Fragment key={key}>
            <tr>
              <td className="ed-rel-cat">{row.category}{row.polarity && POLARITY[row.polarity] ? <span className={`ed-pol ed-pol-${row.polarity}`}>{POLARITY[row.polarity]}</span> : null}</td>
              <td><button type="button" className="dcw-dossier-link" aria-label={`查看${row.name}档案`} onClick={() => onOpenEntity?.(row.id, row.name)}>{DIRECTION[row.direction]} {row.name}</button><span className="ed-node-kind">{row.kind}</span></td>
              <td>{row.labels.join("、")}</td>
              <td>{row.evidence.length + row.events.length > 0 && <button type="button" className="ed-more" onClick={() => setOpenRow(openRow === key ? null : key)}>
                {row.evidence.length ? `${row.evidence.length} 条依据` : ""}{row.evidence.length && row.events.length ? " · " : ""}{row.events.length ? `${row.events.length} 件事` : ""}</button>}</td>
            </tr>
            {detail && <tr className="ed-detail"><td colSpan={4}>
              {row.evidence.map((text, i) => <p key={`e${i}`}>{text}</p>)}
              {row.events.length > 0 && <ul>{row.events.map((text, i) => <li key={`v${i}`}>{text}</li>)}</ul>}
            </td></tr>}
          </Fragment>;
        })}</tbody>
      </table>
    </section>}

    {data.chapters.length > 0 && (() => {
      // 出场轨迹平铺：章号+标题+该章剧情摘要直接可读（对齐角色智能体的出场轨迹）。
      // 默认前 12 条，其余折叠——101 条全平铺会把弹窗撑成无限长。
      const shown = chaptersExpanded ? data.chapters : data.chapters.slice(0, 12);
      const linkedCount = data.chapters.filter((ch) => ch.linked).length;
      const mentionCount = data.chapters.length - linkedCount;
      return <section>
        <h3>出场章节 <span className="entity-dossier-muted">
          {data.chapters.length}{data.chaptersTruncated ? "+" : ""}
          {linkedCount > 0 && ` · 本书出场 ${linkedCount}`}{mentionCount > 0 && ` · 仅提及 ${mentionCount}`}
        </span></h3>
        <div className="ed-timeline">
          {shown.map((ch) => <div key={ch.chapter} className={`ed-timeline-row${ch.linked ? "" : " is-mention"}`}>
            <span className="ed-timeline-ch">第{ch.chapter}章</span>
            <span className="ed-timeline-body">
              <em className="ed-timeline-title">{ch.title || `第 ${ch.chapter} 章`}<i className="ed-timeline-tag">{ch.linked ? "出场" : "提及"}</i></em>
              {ch.text ? <p>{ch.text}</p> : <p className="entity-dossier-muted">（这一章没有留下摘要）</p>}
            </span>
          </div>)}
        </div>
        {data.chapters.length > 12 && (
          <button type="button" className="ed-more" onClick={() => setChaptersExpanded((v) => !v)}>
            {chaptersExpanded ? "收起" : `展开其余 ${data.chapters.length - 12} 条`}
          </button>
        )}
      </section>;
    })()}

    {!data.summary && !data.structure && !data.sections.length && !data.relations.length && !data.chapters.length &&
      <p className="entity-dossier-muted">这个设定还没有档案或关联记录。</p>}
    {data.relationsTruncated && <p className="entity-dossier-muted">关联较多，只展示前 600 条。</p>}
  </div>;
}
