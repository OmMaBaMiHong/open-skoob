import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { BrainstormGallery } from "../components/BrainstormGallery";
import { ScanRankings } from "../components/ScanRankings";
import { Button } from "../components/ui/Button";
import { useBrainstormCards } from "../hooks/use-brainstorm-cards";
import {
  fetchAgentPrototypes, fetchGenres, fetchHotboards, fetchScanPlatforms, fetchTianwangCatalog,
  type AgentPrototype, type GenreInfo, type HotboardSnapshot, type ScanPlatform,
} from "../lib/api";
import { CREATE_RESOURCES, createResourceFromQuery } from "../lib/create-resources";
import { attemptClientLaunch } from "../lib/launch-client";
import { ModelEvalPage } from "./ModelEvalPage";
import { TemplateCard, catalogToBookTemplates } from "./CreateHomePage";

type ShelfTemplate = Parameters<typeof TemplateCard>[0]["template"];

/** 深链带上客户端已支持的定位参数（?template=slug / ?genre=名称），拉起后直接落在对应模板。 */
const clientPathFor = (template: ShelfTemplate): string =>
  template.kind === "book" ? `/create?tianmo=book&template=${encodeURIComponent(template.slug)}`
    : template.kind === "genre" ? `/create?tianmo=genre&genre=${encodeURIComponent(template.name)}`
      : "/create?tianmo=agent";

const launchTemplate = (template: ShelfTemplate) => attemptClientLaunch(clientPathFor(template));

const launchBrainstorm = () => attemptClientLaunch("/create?tianmo=hot");
const launchScan = () => attemptClientLaunch("/create?tianmo=scan");

const genreToTemplate = (genre: GenreInfo): ShelfTemplate => ({
  kind: "genre" as const, id: genre.id, name: genre.name, status: genre.status,
  bountyYuan: genre.bountyYuan, tags: [genre.name], assetId: genre.assetId ?? null,
  coverUrl: genre.coverUrl ?? null,
  description: genre.status === "not_started" ? genre.summary ?? "等待征稿，定稿公开后可用于创作。"
    : genre.summary ?? `选中即挂载「${genre.name}」的写法规范。`,
});

const agentToTemplate = (proto: AgentPrototype): ShelfTemplate => ({
  kind: "agent" as const, id: proto.id, name: proto.name, role: proto.role,
  tags: proto.tags, description: proto.description, assetId: proto.assetId,
  coverUrl: proto.coverUrl ?? null, category: proto.category ?? null,
  status: proto.status ?? null, bountyYuan: proto.bountyYuan ?? 0,
});

/** 云端目录与客户端六个入口同源同卡；执行动作直接打开客户端或下载安装包。 */
function TemplateShelf({ kind }: { kind: "book" | "genre" | "agent" }) {
  const [templates, setTemplates] = useState<ReadonlyArray<ShelfTemplate>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true); setError("");
    const load = async (): Promise<ReadonlyArray<ShelfTemplate>> => {
      if (kind === "book") return catalogToBookTemplates(await fetchTianwangCatalog());
      if (kind === "genre") return (await fetchGenres({ card: true })).map(genreToTemplate);
      return (await fetchAgentPrototypes()).map(agentToTemplate);
    };
    void load()
      .then(items => { if (active) setTemplates(items); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : "资源读取失败"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [kind, revision]);
  if (loading) return <p role="status">正在读取资源…</p>;
  if (error) return <div role="alert"><p>{error}</p><Button onClick={() => setRevision(v => v + 1)}>重新加载</Button></div>;
  if (!templates.length) return <p>暂无可展示的资源。</p>;
  return <div className="sw-template-grid">{templates.map(template =>
    <TemplateCard key={template.id} template={template} isSelected={false}
      onSelect={() => launchTemplate(template)}
      onUse={() => launchTemplate(template)} />)}</div>;
}

function BrainstormShelf() {
  const { cards, loading, error, hasMore, loadMore, retry } = useBrainstormCards(() => true);
  useEffect(() => {
    // 画廊原有布局样式随页签加载（与 CreateHomePage 桌面壳同一套组件样式）。
    void import("../styles/create-workspace.css");
    void import("../styles/create-web.css");
  }, []);
  return <BrainstormGallery shell="web" cards={cards} loading={loading} error={error} hasMore={hasMore}
    onOpen={launchBrainstorm} onChoose={launchBrainstorm} choosingId={null} chooseError={null}
    onLoadMore={loadMore} onRetry={retry} onBrowseChange={() => undefined} />;
}

function ScanShelf() {
  const [platforms, setPlatforms] = useState<ReadonlyArray<ScanPlatform>>([]);
  const [snapshots, setSnapshots] = useState<ReadonlyArray<HotboardSnapshot>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const [platformList, boards] = await Promise.all([fetchScanPlatforms(), fetchHotboards("fiction")]);
      setPlatforms(platformList); setSnapshots(boards.boards);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "榜单读取失败"); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  return <ScanRankings platforms={platforms} snapshots={snapshots} loading={loading} error={error}
    onRefresh={() => void load()} view="highlights" onAnalyze={launchScan} />;
}

export function PlatformResourcesPage() {
  const [params] = useSearchParams();
  const resource = createResourceFromQuery(params);
  return <section>
    <nav className="page-tabs" aria-label="资源分类">{CREATE_RESOURCES.map(entry =>
      <Link key={entry.key} to={`/resources?tianmo=${entry.key}`} aria-current={resource === entry.key ? "page" : undefined}>{entry.label}</Link>)}</nav>
    {resource === "hot" ? <BrainstormShelf />
      : resource === "scan" ? <ScanShelf />
      : resource === "eval" ? <ModelEvalPage embedded />
      : <TemplateShelf kind={resource} />}
  </section>;
}
