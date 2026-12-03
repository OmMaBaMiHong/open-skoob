import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { IconButton } from "./ui/IconButton";
import { fetchGatewayKeys, type GatewayKeyInfo } from "../lib/api";

export function GatewayConnection({ selected, onSelected, activeKeyId, disabled = false }: {
  readonly selected: GatewayKeyInfo | null;
  readonly onSelected: (key: GatewayKeyInfo | null, refreshModels?: boolean) => void;
  readonly activeKeyId?: string | null;
  readonly disabled?: boolean;
}) {
  const [keys, setKeys] = useState<ReadonlyArray<GatewayKeyInfo>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(async (refreshModels = false) => {
    setLoading(true); setError("");
    try {
      const available = (await fetchGatewayKeys()).filter((key) => key.status === "active" && (!key.expiresAt || Date.parse(key.expiresAt) > Date.now()));
      setKeys(available);
      onSelected(available.find(key => key.id === selected?.id) ?? available.find(key => key.selected) ?? null, refreshModels);
    } catch (e) { setError(e instanceof Error ? e.message : "读取中转站授权失败"); }
    finally { setLoading(false); }
  }, [onSelected, selected?.id]);
  useEffect(() => { void load(); }, []);
  return <section className="st-field" aria-label="中转站直接接入">
    <label htmlFor="gateway-credential">API Key</label>
    <p className="st-field-hint">选择 Key 和模型后，点击下方「保存并设为默认」一起生效。我们不会自动领取或配置 Key。</p>
    <div className="st-key-row">
      <select id="gateway-credential" value={selected?.id ?? ""} onChange={(e) => onSelected(keys.find(key => key.id === e.target.value) ?? null)} disabled={disabled || loading}>
        <option value="">{loading ? "正在读取中转站授权…" : keys.length ? "请选择要接入的 Key" : error ? "读取失败，请刷新重试" : "暂无可用 Key，请刷新列表"}</option>
        {keys.map((key) => <option key={key.id} value={key.id}>{key.name || "未命名"} · 尾号 {key.last4} · {key.groupName || (key.groupId ? `分组 ${key.groupId}` : "未分组")}{key.id === activeKeyId ? " · 当前在用" : ""}</option>)}
      </select>
      <IconButton size="sm" variant="secondary" disabled={loading || disabled} onClick={() => void load(true)} title="刷新授权列表" aria-label="刷新授权列表">
        <RefreshCw size={14} className={loading ? "spin" : ""} />
      </IconButton>
    </div>
    {loading && <p role="status">正在读取中转站授权…</p>}
    {!loading && !keys.length && !error && <p className="st-field-hint">中转站暂无可用 Key。请前往顶部「配置入口 · 领取 API Key」管理 Key，再回来刷新；或点击左侧「新增自定义服务」手动填写。</p>}
    <p className="st-field-hint">可用模型和额度取决于所选 Key 的分组。使用会员套餐时，请选择已绑定会员分组的 Key。需要同时使用多个分组或 Key，或想手动填写其他 Key，请点击左侧「新增自定义服务」，分别配置。</p>
    {error && <p role="alert">{error}</p>}
    {error && <p className="st-field-hint">列表读取失败时，也可以先点击左侧「新增自定义服务」手动填写 Key。</p>}
    {selected && selected.id !== activeKeyId && <p role="status">所选 Key 尚未保存，请在下方保存并设为默认。</p>}
  </section>;
}
