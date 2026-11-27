import { Fragment, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowUpRight } from "lucide-react";
import { PredefinedBookRewardDialog } from "../components/PredefinedBookRewardDialog";
import { Button } from "../components/ui/Button";
import { startOAuthLogin } from "../lib/account";
import { fetchAgentPrototypes, fetchGenres, fetchTianwangCatalog } from "../lib/api";
import { readAuth } from "../lib/auth-storage";
import { fetchRewardCampaigns, REWARD_CAMPAIGN_ORDER, REWARD_CAMPAIGNS, rewardAmount, useRewardCampaigns,
  type RewardCampaign, type RewardOffer, type RewardTaskKind } from "../lib/reward-campaigns";
import "../styles/reward-campaigns.css";

const STATUS_LABEL = { open: "", preparing: "待开启", closed: "已领完", unavailable: "状态待核对" } as const;
type Task = RewardOffer & { title: string };

async function loadTasks(kind: RewardTaskKind, signal: AbortSignal) {
  const directory = kind === "genre" ? fetchGenres({ card: true }).then(items => items.map(item => ({
    id: item.bountyAssetId ?? item.assetId, title: item.name, amountYuan: item.bountyYuan, listed: item.status === "not_started",
  }))) : kind === "agent" ? fetchAgentPrototypes().then(items => items.map(item => ({
    id: item.assetId, title: item.name, amountYuan: item.bountyYuan, listed: item.status === "not_started",
  }))) : undefined;
  const [campaigns, entries] = await Promise.all([fetchRewardCampaigns(kind, signal).catch(() => undefined), directory]);
  const offers = campaigns?.offers;
  if (!offers) {
    if (kind === "book") {
      const { authors } = await fetchTianwangCatalog();
      const tasks = authors.flatMap(author => author.books.flatMap(book => book.assetId && book.bountyYuan
        ? [{ id: book.assetId, title: book.title, amountYuan: book.bountyYuan }] : []));
      return { tasks: [...new Map(tasks.map(task => [task.id, task])).values()], missing: false, verified: false };
    }
    const tasks = entries?.flatMap(entry => entry.listed && entry.id && entry.amountYuan
      ? [{ id: entry.id, title: entry.title, amountYuan: entry.amountYuan }] : []) ?? [];
    return { tasks, missing: false, verified: false };
  }
  const names = new Map(entries?.map(entry => [entry.id, entry.title]));
  const tasks = offers.flatMap(task => {
    const title = task.title ?? names?.get(task.id);
    return title ? [{ ...task, title }] : [];
  });
  return { tasks, missing: tasks.length !== offers.length, verified: true };
}

function RewardTaskList({ kind }: { kind: RewardTaskKind }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof loadTasks>>>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [book, setBook] = useState<Task>();
  const heading = useRef<HTMLHeadingElement>(null);
  const navigate = useNavigate();
  const meta = REWARD_CAMPAIGNS[kind];

  useEffect(() => {
    heading.current?.focus();
    heading.current?.scrollIntoView?.({ block: "start" });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    void loadTasks(kind, controller.signal)
      .then(value => { if (!controller.signal.aborted) setResult(value); })
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [kind, attempt]);

  return <section id="reward-offers" className="reward-offers" aria-labelledby="reward-offers-title">
    <h2 ref={heading} id="reward-offers-title" tabIndex={-1}>{meta.title}</h2>
    <p>{meta.rule}</p>
    {!result && !error && <p role="status">正在读取可参与的任务…</p>}
    {error && <p role="alert">暂时无法读取任务。<Button variant="ghost" size="sm" onClick={() => setAttempt(value => value + 1)}>重试</Button></p>}
    {result && !result.verified && !error && <p role="status">
      {result.tasks.length ? "当前显示目录里的活动任务，参与资格以平台台账核对为准。" : "暂未读到可参与的任务。"}
      <Button variant="ghost" size="sm" onClick={() => setAttempt(value => value + 1)}>重新核对</Button>
    </p>}
    {result?.missing && !error && <p role="status">部分任务正在同步。<Button variant="ghost" size="sm" onClick={() => setAttempt(value => value + 1)}>刷新</Button></p>}
    {result?.verified && !result.tasks.length && !result.missing && <p>这项活动的任务已领完。</p>}
    {result && result.tasks.length > 0 && <ul className="reward-offer-list">{result.tasks.map(task => <li key={task.id}>
      {kind === "book" ? <button type="button" onClick={() => {
        if (!readAuth()) { startOAuthLogin(window.location.href); return; }
        setBook(task);
      }}><span>{task.title}</span><strong>¥{task.amountYuan}</strong></button>
        : <Link to={`/create?${new URLSearchParams({ tianmo: kind, reward: task.id })}`}><span>{task.title}</span><strong>¥{task.amountYuan}</strong></Link>}
    </li>)}</ul>}
    {book && <PredefinedBookRewardDialog book={{ assetId: book.id, title: book.title, amountYuan: book.amountYuan }}
      onClose={() => setBook(undefined)} onStarted={slug => navigate(`/deconstruction/${encodeURIComponent(slug)}`)} />}
  </section>;
}

export function PlatformTasksPage() {
  const [params] = useSearchParams();
  const selected = params.get("activity");
  const active = selected === "book" || selected === "genre" || selected === "agent" ? selected : undefined;
  const { campaigns, loading, publicationHref } = useRewardCampaigns();
  const byKind = new Map(campaigns.map(item => [item.kind, item]));
  return <section className="reward-tasks" aria-labelledby="reward-tasks-title">
    <header className="reward-tasks-head">
      <h1 id="reward-tasks-title">奖励任务</h1>
      <p>符合活动条件后，奖励发至中转站余额。</p>
    </header>
    <section className="reward-poster-grid" aria-label="创作奖励活动" aria-busy={loading}>
      {REWARD_CAMPAIGN_ORDER.map(kind => {
        const meta = REWARD_CAMPAIGNS[kind];
        const campaign: RewardCampaign | undefined = byKind.get(kind);
        const status = campaign ? STATUS_LABEL[campaign.status] : loading ? "" : STATUS_LABEL.unavailable;
        const amount = campaign ? rewardAmount(campaign.amountsYuan) : "";
        return <article key={kind} data-activity={kind} className={`reward-poster${active === kind ? " is-selected" : ""}`}>
          <Link to={kind === "publication" ? publicationHref ?? "/library" : `/tasks?activity=${kind}#reward-offers`} aria-current={active === kind ? "location" : undefined}>
            <img className="reward-poster-art" src={`/rewards/${meta.art}.webp`} alt="" width={720} height={960} decoding="async" />
            {amount && <strong className="reward-poster-amount">{amount}</strong>}
            {status && <span className="reward-poster-status">{status}</span>}
            <header className="reward-poster-content">
              <h2 className="reward-poster-title">{meta.title}</h2>
              <span className="reward-poster-action"><span>{meta.action}</span><ArrowUpRight size={17} aria-hidden /></span>
            </header>
          </Link>
        </article>;
      })}
    </section>
    {active && <RewardTaskList key={active} kind={active} />}
    <details className="reward-rules"><summary>活动规则</summary><dl>
      {REWARD_CAMPAIGN_ORDER.map(kind => <Fragment key={kind}><dt>{REWARD_CAMPAIGNS[kind].title}</dt><dd>{REWARD_CAMPAIGNS[kind].rule}</dd></Fragment>)}
    </dl></details>
  </section>;
}
