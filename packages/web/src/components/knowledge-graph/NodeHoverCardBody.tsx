/**
 * 悬停信息卡的结构化档案体 —— 与拆书页"点节点看档案"同一份数据
 * （/tianyan/graph/node/:graphId/:name）：属性、出场章节、关联关系、活动时间线。
 * 角色节点额外合并角色 dossier（出场轨迹/循环/伏笔），与拆书页点击卡同源。
 */
import type { CSSProperties } from "react";
import type { CharacterDossier, GraphNodeDetail } from "../../lib/api";
// 字段中文映射与拆书页节点卡同一份（payloadEntries 输出 [中文标签, 文本]，lib 公共层）。
import { payloadEntries } from "../../lib/node-payload";

const line: CSSProperties = {
  fontSize: "var(--fs-xs)",
  lineHeight: 1.65,
  display: "-webkit-box",
  WebkitLineClamp: 6,
  WebkitBoxOrient: "vertical",
  overflow: "hidden",
  marginBottom: 6,
};

const sectionTitle: CSSProperties = {
  fontSize: "var(--fs-xs)",
  opacity: 0.65,
  margin: "6px 0 2px",
  fontWeight: 600,
};

export function NodeHoverCardBody({ detail, relZh, character }: {
  readonly detail: GraphNodeDetail;
  readonly relZh?: (relation: string) => string;
  /** 角色 dossier（拆书页角色点击卡同源）：存在时补出场轨迹/循环/伏笔。 */
  readonly character?: CharacterDossier | null;
}) {
  const card = detail.card;
  if (!card) return <div style={{ opacity: 0.6, fontSize: "var(--fs-xs)" }}>暂无该节点的档案数据。</div>;

  const payloadRows = payloadEntries(card.payload).slice(0, 8);
  const summary = card.summary ?? "";

  return (
    <div>
      {summary && <div style={line}>{summary}</div>}
      {payloadRows.length > 0 && (
        <div>
          <div style={sectionTitle}>档案字段</div>
          {payloadRows.map(([k, v], i) => (
            <div key={`${k}-${i}`} style={{ fontSize: "var(--fs-xs)", lineHeight: 1.6, display: "flex", gap: 6 }}>
              <span style={{ opacity: 0.6, flexShrink: 0 }}>{k}</span>
              <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{v}</span>
            </div>
          ))}
        </div>
      )}
      {detail.chapters.length > 0 && (
        <div>
          <div style={sectionTitle}>出场轨迹 · {detail.chapters.length} 处</div>
          <div style={{ ...line, marginBottom: 0 }}>
            {/* 标题自带「第N章」前缀，去掉避免「第16章 第16章」重复 */}
            {detail.chapters.slice(0, 4).map((ch) => {
              const t = ch.title.replace(/^第\s*\d+\s*章[：:·\s]*/, "");
              const brief = ch.summary ? ` — ${ch.summary.slice(0, 46)}${ch.summary.length > 46 ? "…" : ""}` : "";
              return <div key={ch.number}>第{ch.number}章 {t}{brief}</div>;
            })}
            {detail.chapters.length > 4 && (
              <div style={{ opacity: 0.55 }}>…其余 {detail.chapters.length - 4} 处，点开档案可看全部</div>
            )}
          </div>
        </div>
      )}
      {detail.relations.length > 0 && (
        <div>
          <div style={sectionTitle}>关联关系</div>
          <div style={line}>
            {detail.relations.slice(0, 8).map((r, i) => (
              <span key={i} style={{ marginRight: 8, whiteSpace: "nowrap" }}>
                {r.direction === "out" ? "→" : "←"} {relZh ? relZh(r.relation) : r.relation} {r.target}
              </span>
            ))}
          </div>
        </div>
      )}
      {character && character.timeline.length > 0 && (
        <div>
          <div style={sectionTitle}>出场轨迹</div>
          <div style={line}>
            {character.timeline.slice(0, 6).map((t, i) => (
              <div key={i}>第{t.chapter}章 {t.chapterTitle} · {t.summary}</div>
            ))}
          </div>
        </div>
      )}
      {character && character.cycles.length > 0 && (
        <div>
          <div style={sectionTitle}>循环</div>
          <div style={line}>{character.cycles.join("、")}</div>
        </div>
      )}
      {character && character.foreshadows.length > 0 && (
        <div>
          <div style={sectionTitle}>伏笔</div>
          <div style={line}>
            {character.foreshadows.slice(0, 6).map((f, i) => (
              <div key={i}>{f.title}：{f.setup} → {f.payoff}</div>
            ))}
          </div>
        </div>
      )}
      {detail.events.length > 0 && (
        <div>
          <div style={sectionTitle}>活动时间线</div>
          <div style={line}>
            {detail.events.slice(0, 5).map((ev, i) => (
              <div key={i}>R{ev.round} · {ev.action}</div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
