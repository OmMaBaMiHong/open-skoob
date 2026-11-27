/**
 * SharedDeconstructionPage —— 拆书分享的免登录只读页。
 *
 * token 即授权（同剧场分享）：拿到链接就能看这本书的拆解资产——顶部数据带、
 * 实体档案卡（点开一张卡 = 展开它的全档案）、各类资产目录。站内搜不到、
 * 不进公开列表；每个实体卡就是海报上"可点数据"的落地处。
 */
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { fetchDeconShare, fetchDeconShareAssets, fetchShareDossier, type DeconShareMeta, type ShareDossier } from "../lib/api";
import { Button } from "../components/ui/Button";
import "./SharedDeconstructionPage.css";

interface ShareItem {
  readonly id?: string;
  readonly entityId?: string;
  readonly name?: string;
  readonly title?: string;
  readonly summary?: string;
}

interface StatChip { readonly value: string; readonly label: string }

function statsFromCategories(meta: DeconShareMeta): ReadonlyArray<StatChip> {
  const picks: Array<[string, string]> = [
    ["智能体", "智能体卡"],
    ["角色", "角色档案"],
    ["势力", "势力档案"],
    ["逆向大纲", "逆向大纲"],
    ["循环", "循环骨架"],
    ["认知", "认知档案"],
  ];
  const chips: StatChip[] = [];
  for (const [keyword, label] of picks) {
    const category = meta.categories.find((cat) => cat.label.includes(keyword) && cat.count > 0);
    if (category && !chips.some((chip) => chip.value === String(category.count))) {
      chips.push({ value: String(category.count), label });
    }
  }
  return chips.slice(0, 4);
}

export function SharedDeconstructionPage() {
  const { token } = useParams<{ token: string }>();
  const [meta, setMeta] = useState<DeconShareMeta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openKind, setOpenKind] = useState<string | null>(null);
  const [items, setItems] = useState<ReadonlyArray<ShareItem>>([]);
  const [itemsLoading, setItemsLoading] = useState(false);
  const [characterKind, setCharacterKind] = useState<string | null>(null);
  const [characterItems, setCharacterItems] = useState<ReadonlyArray<ShareItem>>([]);
  const [openEntity, setOpenEntity] = useState<string | null>(null);
  const [dossier, setDossier] = useState<ShareDossier | null>(null);
  const [dossierLoading, setDossierLoading] = useState(false);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    fetchDeconShare(token)
      .then((data) => {
        if (cancelled) return;
        setMeta(data);
        const kind = data.categories.find((cat) => cat.label.includes("角色") && cat.count > 0)?.kind;
        if (kind) {
          setCharacterKind(kind);
          fetchDeconShareAssets(token, kind)
            .then((page) => {
              if (!cancelled) setCharacterItems(((page as { items?: ReadonlyArray<ShareItem> }).items ?? []).slice(0, 6));
            })
            .catch(() => undefined);
        }
      })
      .catch(() => { if (!cancelled) setError("分享链接无效或已失效。"); });
    return () => { cancelled = true; };
  }, [token]);

  const toggleKind = async (kind: string) => {
    if (openKind === kind || !token) { setOpenKind(null); return; }
    setOpenKind(kind);
    setItemsLoading(true);
    try {
      const page = await fetchDeconShareAssets(token, kind) as { items?: ReadonlyArray<ShareItem>; rows?: ReadonlyArray<ShareItem> };
      setItems(page.items ?? page.rows ?? []);
    } catch {
      setItems([]);
    } finally {
      setItemsLoading(false);
    }
  };

  const expandEntity = async (item: ShareItem) => {
    const entityId = item.entityId;
    if (!token || !entityId) return;
    if (openEntity === entityId) { setOpenEntity(null); setDossier(null); return; }
    setOpenEntity(entityId);
    setDossier(null);
    setDossierLoading(true);
    try {
      setDossier(await fetchShareDossier(token, entityId));
    } catch {
      setDossier(null);
    } finally {
      setDossierLoading(false);
    }
  };

  return <div className="shared-deconstruction-page">
    <header className="sdc-brand">焚决 <span>· Burn Art</span></header>
    {error && <div className="sdc-card"><p className="sdc-error">{error}</p><Link to="/create" className="sdc-cta">去焚决看看 →</Link></div>}
    {!error && !meta && <div className="sdc-card"><p className="sdc-loading">正在读取分享内容…</p></div>}
    {meta && <div className="sdc-card">
      <p className="sdc-kicker">拆书资产 · 已被复用 {meta.reuseCount} 次</p>
      <h1>{meta.title}</h1>
      <p className="sdc-byline">
        {meta.author && <>原作 {meta.author} · </>}
        拆解师：{meta.creatorName ?? "匿名"}
      </p>
      {meta.summary && <p className="sdc-summary">{meta.summary}</p>}
      {statsFromCategories(meta).length > 0 && <div className="sdc-stats">
        {statsFromCategories(meta).map((chip) => <div key={chip.label} className="sdc-stat">
          <b>{chip.value}</b><span>{chip.label}</span>
        </div>)}
      </div>}

      {characterKind && characterItems.length > 0 && <div className="sdc-section">
        <h2>角色与势力档案 <span>点开一张卡，看完整档案</span></h2>
        <div className="sdc-entity-grid">
          {characterItems.map((item, index) => {
            const entityId = item.entityId ?? "";
            const expanded: boolean = !!openEntity && openEntity === entityId;
            return <div key={item.id ?? index} className="sdc-entity">
              <button className="sdc-entity-head" onClick={() => void expandEntity(item)} aria-expanded={expanded}>
                <b>{item.name ?? item.title ?? "未命名"}</b>
                <span>{expanded ? "收起" : "看档案"}</span>
              </button>
              {item.summary && !expanded && <p className="sdc-entity-summary">{item.summary}</p>}
              {expanded && <div className="sdc-entity-body">
                {dossierLoading && <p className="sdc-item-loading">正在展开档案…</p>}
                {!dossierLoading && dossier && <>
                  {dossier.summary && <p className="sdc-entity-summary">{dossier.summary}</p>}
                  {dossier.sections.slice(0, 3).map((section) => <div key={section.title} className="sdc-entity-section">
                    {section.fields.slice(0, 3).map((field) => <div key={field.label} className="sdc-field">
                      <em>{field.label}</em><span>{field.value}</span>
                    </div>)}
                  </div>)}
                  {dossier.relations.length > 0 && <div className="sdc-entity-section">
                    <div className="sdc-field"><em>关系</em><span>{dossier.relations.map((relation) => `${relation.name}（${relation.category}）`).slice(0, 4).join("、")}</span></div>
                  </div>}
                </>}
                {!dossierLoading && !dossier && <p className="sdc-item-loading">这份档案暂时无法展开。</p>}
              </div>}
            </div>;
          })}
        </div>
      </div>}

      {meta.categories.length > 0 && <div className="sdc-cats">
        {meta.categories.filter((cat) => cat.count > 0).map((cat) => <div key={cat.kind} className="sdc-cat">
          <button className="sdc-cat-head" onClick={() => void toggleKind(cat.kind)} aria-expanded={openKind === cat.kind}>
            <span>{cat.label}</span><span className="sdc-cat-count">{cat.count}</span>
          </button>
          {openKind === cat.kind && <ul className="sdc-items">
            {itemsLoading && <li className="sdc-item-loading">读取中…</li>}
            {!itemsLoading && items.length === 0 && <li className="sdc-item-loading">暂无可展示的条目</li>}
            {!itemsLoading && items.map((item, index) => (
              <li key={item.id ?? index}>{item.name ?? item.title ?? `#${index + 1}`}</li>
            ))}
          </ul>}
        </div>)}
      </div>}

      <div className="sdc-foot">
        <p>这套资产可以整包复用：直接挂为你的创作母本，二创开书。</p>
        <Link to="/create" className="sdc-cta">登录焚决，复用这套资产 →</Link>
      </div>
    </div>}
    <footer className="sdc-footer">本页面由分享链接直接打开，只读、不进入平台公开列表。<Button variant="ghost" size="sm" onClick={() => window.location.href = "/site"}>了解焚决</Button></footer>
  </div>;
}
