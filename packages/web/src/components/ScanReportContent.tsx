import { TrendingUp, PenLine } from "lucide-react";
import type { ScanPlatform, ScanReport, ScanSection, ScanTopic } from "../lib/api";

/** 可行性 → 徽标样式（高/中/低）。 */
function feasClass(feasibility?: string): string {
  if (feasibility?.includes("高")) return "scan-feas scan-feas--high";
  if (feasibility?.includes("低")) return "scan-feas scan-feas--low";
  return "scan-feas scan-feas--mid";
}

function SectionBlock({ section }: { readonly section: ScanSection }) {
  return (
    <section className="scan-section">
      <h3 className="scan-section-t">{section.title}</h3>
      {section.type === "table" && section.headers && section.rows ? (
        <div className="scan-table-wrap">
          <table className="scan-table">
            <thead>
              <tr>{section.headers.map((header, i) => <th key={i}>{header}</th>)}</tr>
            </thead>
            <tbody>
              {section.rows.map((row, i) => (
                <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <ul className="scan-list">
          {(section.items ?? []).map((item, i) => <li key={i}>{item}</li>)}
        </ul>
      )}
    </section>
  );
}

function TopicCard({ topic, onUse }: {
  readonly topic: ScanTopic;
  readonly onUse: (topic: ScanTopic) => void;
}) {
  const rows: ReadonlyArray<[string, string | undefined]> = [
    ["题材组合", topic.genre],
    ["目标读者", topic.audience],
    ["能爆的原因（假设，待拆文验证）", topic.whyHot],
    ["市场验证", topic.market],
    ["差异化定位", topic.differentiation],
    ["失败风险", topic.risk],
    ["验证动作", topic.validation],
    ["篇幅/平台", topic.lengthPlatform],
  ];
  return (
    <div className="scan-topic">
      <header className="scan-topic-h">
        <TrendingUp size={15} />
        <strong>{topic.title}</strong>
        <span className={feasClass(topic.feasibility)}>可行性 {topic.feasibility ?? "中"}</span>
      </header>
      {topic.feasibilityReason && <p className="scan-topic-feas">{topic.feasibilityReason}</p>}
      <details className="scan-topic-details">
      <summary>查看依据与风险</summary>
      <dl className="scan-topic-rows">
        {rows.filter(([, value]) => value).map(([label, value]) => (
          <div className="scan-topic-row" key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      </details>
      <button className="scan-topic-use" onClick={() => onUse(topic)}>
        <PenLine size={13} /> 用这个开写
      </button>
    </div>
  );
}

export function ScanReportContent({ report, platform, onUse }: {
  readonly report: ScanReport;
  readonly platform: ScanPlatform;
  readonly onUse: (topic: ScanTopic) => void;
}) {
  return (      <article className="scan-report" >
        <p className="scan-report-range">本报告范围：{report.boardIds.map((id) => platform.boards.find((board) => board.id === id)?.name ?? id).join("、")}</p>
        {report.qualityNote && <p className="scan-quality">样本提示：{report.qualityNote}</p>}
        {report.report.overview && <section className="scan-discovery"><span className="scan-eyebrow">核心发现</span><p>{report.report.overview}</p></section>}
        {report.topics?.length > 0 && <section className="scan-section"><h3 className="scan-section-t">值得写的方向 <span>从一个方向开始，再写出你的不同</span></h3>
          <div className="scan-topics">{report.topics.map((topic, index) => <TopicCard key={`${report.id}-${index}`} topic={topic} onUse={onUse} />)}</div></section>}
        {!!report.report.sections?.length && <nav className="scan-contents" aria-label="报告目录">{report.report.sections.map((section, index) => <a key={index} href={`#scan-${report.id}-${index}`} onClick={(event) => {
          event.preventDefault(); document.getElementById(`scan-${report.id}-${index}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
        }}>{section.title}</a>)}</nav>}
        {report.report.sections?.map((section, index) => <div id={`scan-${report.id}-${index}`} className="scan-anchor" key={index}><SectionBlock section={section} /></div>)}
        {report.report.oneLiner && <p className="scan-oneliner">{report.report.oneLiner}</p>}
      </article>
);
}

export function formatScanTime(value: string): string {
  return new Date(value).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function scanTopicSeed(topic: ScanTopic, report: ScanReport, platformName: string): string {
  return [
    `【扫榜选题】${topic.title}`, topic.genre ? `题材：${topic.genre}` : "", topic.audience ? `读者：${topic.audience}` : "",
    topic.differentiation ? `差异化：${topic.differentiation}` : "", topic.risk ? `注意：${topic.risk}` : "",
    `来源：${platformName} · ${report.mode === "long" ? "长篇" : "短篇"}扫榜报告 #${report.id}（${formatScanTime(report.createdAt)}）`,
  ].filter(Boolean).join("\n");
}
