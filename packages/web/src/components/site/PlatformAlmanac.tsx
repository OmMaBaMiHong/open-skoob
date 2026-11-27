import { useEffect, useState, type CSSProperties } from 'react';
import { SITE_CASES, type SiteCaseId } from './site-content';
import '../../styles/platform-almanac.css';

type Day = {
  date: string; tokens: number; newMembers: number | null; clicks: number;
  novels: number; ideas: number; scans: number; dramas: number;
};
type Report = {
  asOf: string; date: string; logStart: string | null;
  totals: { accounts: number; members: number; titles: number; dramas: number; tokens: number };
  days: Day[];
};

const metrics = [
  { key: 'newMembers', label: '新增会员', unit: '人', note: '云端会员快照未记录首次开通日期' },
  { key: 'clicks', label: '用户点击', unit: '次', note: '已记录的热榜条目和脑洞卡点击次数' },
  { key: 'novels', label: '生成小说', unit: '部', note: '按作品首次有正文章节的入库日计，每部计一次', work: 'novel' },
  { key: 'ideas', label: '采集脑洞', unit: '条', note: '当日新入库的脑洞卡' },
  { key: 'scans', label: '扫榜', unit: '次', note: '当日成功入库的扫榜报告' },
  { key: 'dramas', label: '生成短剧项目', unit: '个', note: '当日创建的短剧制作项目', work: 'drama' },
] as const;
const totals = [
  ['accounts', '平台账号'], ['members', '当前会员'], ['titles', '改编小说题材'], ['dramas', '短剧制作项目'],
] as const;
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const weekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'long', timeZone: 'Asia/Shanghai' });
const lunar = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { month: 'long', day: 'numeric', timeZone: 'Asia/Shanghai' });

function lunarDate(date: Date) {
  const parts = lunar.formatToParts(date);
  const n = Number(parts.find(p => p.type === 'day')?.value);
  const tens = n <= 10 ? '初' : n < 20 ? '十' : n < 30 ? '廿' : '';
  const day = n === 20 ? '二十' : n === 30 ? '三十' : tens + '一二三四五六七八九十'[(n - 1) % 10];
  return (parts.find(p => p.type === 'month')?.value ?? '') + day;
}

function Tokens({ amount }: { amount: number | undefined }) {
  if (amount === undefined) return <b>—</b>;
  const divisor = amount >= 1e8 ? 1e8 : amount >= 1e4 ? 1e4 : 1;
  return <div className="cal-tokens" title={numberFormat.format(amount) + ' Token'}>
    <b>{numberFormat.format(amount / divisor)}</b>{divisor > 1 && <em>{divisor === 1e8 ? '亿' : '万'}</em>}
  </div>;
}

function DailyLeaf({ day, active, choose }: { day: Day; active: SiteCaseId; choose: (id: SiteCaseId) => void }) {
  const date = new Date(day.date + 'T12:00:00+08:00');
  return <>
    <div className="cal-date"><strong>{day.date.slice(5).replace('-', '/')}</strong><span>{weekday.format(date)}　{lunarDate(date)}</span></div>
    <div className="cal-day-tokens"><span>当日 Token 消耗</span><Tokens amount={day.tokens} /></div>
    <div className="cal-metrics">{metrics.map(metric => {
      const value = day[metric.key];
      const work = 'work' in metric ? metric.work : undefined;
      const content = <><b className={value === null ? 'cal-missing' : undefined}>{value === null ? '未记录' : numberFormat.format(value)}</b><small>{value === null ? '' : metric.unit}</small>
        <span>{metric.label}{work && <i aria-hidden="true"> ↗</i>}</span></>;
      return work
        ? <button type="button" data-metric={metric.key} key={metric.key} title={metric.note} aria-pressed={active === work} onClick={() => choose(work)}>{content}</button>
        : <div data-metric={metric.key} key={metric.key} title={metric.note} aria-label={value === null ? metric.label + '：' + metric.note : undefined}>{content}</div>;
    })}</div>
  </>;
}

export function PlatformAlmanac({ active, choose, nextWork }: { active: number; choose: (id: SiteCaseId) => void; nextWork: () => void }) {
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [turn, setTurn] = useState<{ previous: Day; backwards: boolean } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let fetching = false;
    async function refresh() {
      if (document.hidden || fetching) return;
      fetching = true;
      try {
        const response = await fetch('/api/v1/platform/creation-report', { signal: controller.signal });
        if (!response.ok) throw new Error('report unavailable');
        const data: Report = await response.json();
        if (!controller.signal.aborted) { setReport(data); setError(false); }
      } catch { if (!controller.signal.aborted) setError(true); }
      finally { fetching = false; }
    }
    void refresh();
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [retry]);
  useEffect(() => {
    if (!turn) return;
    const timer = window.setTimeout(() => setTurn(null), 480);
    return () => clearTimeout(timer);
  }, [turn]);
  const index = Math.max(0, report?.days.findIndex(row => row.date === selected) ?? 0);
  const day = report?.days[index];
  const work = SITE_CASES[active];
  function page(offset: number) {
    const target = report?.days[index + offset];
    if (!target || !day) return;
    setTurn({ previous: day, backwards: offset > 0 });
    setSelected(index + offset === 0 ? null : target.date);
  }
  return <section className="sw-almanac" aria-label="平台总统计与创作日报" style={{ '--work-color': work.color } as CSSProperties}>
    <div className="cal-spread">
      <section className="cal-stub"><h2>平台总统计</h2><div className="cal-total"><span>累计 Token 消耗</span><Tokens amount={report?.totals.tokens} />
        <small>{report?.logStart ? '云端日志　' + report.logStart.slice(5).replace('-', '.') + '—' + report.date.slice(5).replace('-', '.') : '云端调用日志'}</small></div>
        <dl>{totals.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{report ? numberFormat.format(report.totals[key]) : '—'}</dd></div>)}</dl>
        {report && <time dateTime={report.asOf} title={new Date(report.asOf).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}>截至 {report.date.replaceAll('-', '.')}</time>}
      </section>
      <section className="cal-pad"><header><h2>创作日报</h2><small>云端记录</small></header>
        <div className="cal-stack">{day ? <>
          <div key={day.date} className={'cal-leaf' + (turn && !turn.backwards ? ' cal-enter' : '')}><DailyLeaf day={day} active={work.id} choose={choose} /></div>
          {turn && <div key={'old-' + turn.previous.date} className={'cal-leaf cal-old' + (turn.backwards ? ' cal-leave' : '')} aria-hidden="true" ref={el => el?.setAttribute('inert', '')}><DailyLeaf day={turn.previous} active={work.id} choose={choose} /></div>}
        </> : <div className="cal-status" role="status">{error ? <>云端统计暂时不可用 <button type="button" onClick={() => setRetry(r => r + 1)}>重试</button></> : '正在读取云端日报…'}</div>}</div>
        <nav aria-label="日报翻页"><button type="button" aria-label="查看前一天" disabled={!report || index >= report.days.length - 1} onClick={() => page(1)}>‹ 前一天</button><time aria-live="polite" dateTime={day?.date}>{day?.date.replaceAll('-', '.')}</time><button type="button" aria-label="查看后一天" disabled={!index} onClick={() => page(-1)}>后一天 ›</button></nav>
      </section>
    </div>
    <div className="cal-exhibit"><i /><small>在展</small><b>{work.title}</b><button type="button" onClick={nextWork} aria-label="切换下一件展品">→</button></div>
  </section>;
}
