import { createHash } from "node:crypto";
import { COVER_PROVIDER_PRESETS, coverSecretKey, getAllEndpoints, resolveServiceModelsBaseUrl } from "@skoob/core";
import { currentUserSecrets } from "../credential-adapter.js";
import { isImageGenerationModelId, loadUserModelConfigView, normalizeServiceConfig, rawServiceModelCache, resolveConfiguredServiceBaseUrl } from "./model-resolver.js";

type Model = { id: string; name: string };
interface CatalogSource {
  service: string;
  label: string;
  key: string;
  url?: string;
  declared: string[];
}
type Probe = (service: string, url: string, key: string) => Promise<{ models: Model[]; error?: string }>;
const pendingProbes = new Map<string, ReturnType<Probe>>();

// Opening Settings and Composer together uses the same upstream request for this credential.
function probeOnce(cacheKey: string, load: () => ReturnType<Probe>) {
  const pending = pendingProbes.get(cacheKey);
  if (pending) return pending;
  const request = load().finally(() => pendingProbes.delete(cacheKey));
  pendingProbes.set(cacheKey, request);
  return request;
}

export async function collectImageModelCatalog(root: string, refresh: boolean, deps: {
  userModelCacheKey: (service: string) => string;
  gatewayModelCacheKey: (key: string) => string;
  probe: Probe;
}) {
  const [secrets, config] = await Promise.all([currentUserSecrets(), loadUserModelConfigView(root)]);
  const configured = normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services);
  const sources: CatalogSource[] = [];
  for (const ep of getAllEndpoints()) {
    const key = secrets.services[ep.id]?.apiKey;
    if (!key || ep.id === "custom") continue;
    const gateway = ep.id === "gaotk";
    const entry = configured.find(s => s.service === ep.id);
    const url = gateway ? resolveServiceModelsBaseUrl(ep.id) : await resolveConfiguredServiceBaseUrl(root, ep.id, entry?.baseUrl);
    sources.push({
      service: ep.id, label: gateway ? "OpenSkoob 中转站" : ep.label, key, url,
      declared: gateway ? [] : ep.models.filter(m => m.enabled !== false).map(m => m.id),
    });
  }
  for (const item of configured.filter(s => s.service === "custom" && s.baseUrl)) {
    const label = item.name ?? "Custom";
    const service = `custom:${label}`;
    const key = secrets.services[service]?.apiKey;
    if (key) sources.push({ service, label, key, url: item.baseUrl, declared: [...(item.models ?? [])] });
  }
  const errors: Record<string, string> = {};
  const groups = new Map<string, { service: string; label: string; models: Map<string, Model> }>();
  function add(service: string, label: string, model: Model) {
    const group = groups.get(service) ?? { service, label, models: new Map<string, Model>() };
    group.models.set(model.id, model);
    groups.set(service, group);
  }
  const catalogs = await Promise.all(sources.map(async source => {
    const { service, key, url, label } = source;
    const gateway = service === "gaotk";
    const cacheKey = gateway ? deps.gatewayModelCacheKey(key)
      : `${deps.userModelCacheKey(service)}::${url ?? ""}::${createHash("sha256").update(key).digest("hex")}`;
    const cached = rawServiceModelCache.get(cacheKey);
    let raw = cached?.models;
    const needsDiscovery = !raw && (gateway || service.startsWith("custom:"));
    if (url && (refresh || cached?.stale || needsDiscovery)) {
      const probe = await probeOnce(cacheKey, () => deps.probe(service, url, key));
      if (probe.error) {
        errors[service] = probe.error;
        const last = rawServiceModelCache.get(cacheKey);
        raw = last?.models;
        rawServiceModelCache.set(cacheKey, { models: raw ?? [], at: last?.at ?? 0, stale: true });
      } else {
        raw = probe.models;
        rawServiceModelCache.set(cacheKey, { models: raw, at: Date.now() });
      }
    }
    return [...source.declared.map(id => ({ id, name: id })), ...(raw ?? [])].filter(m => isImageGenerationModelId(m.id, label, service));
  }));
  sources.forEach((s, i) => catalogs[i]!.forEach(m => add(s.service, s.label, m)));
  for (const provider of COVER_PROVIDER_PRESETS) {
    if (!secrets.services[coverSecretKey(provider.service)]?.apiKey && !secrets.services[provider.service]?.apiKey) continue;
    for (const id of provider.models) add(provider.service, provider.label, { id, name: id });
  }
  return { groups: [...groups.values()].map(g => ({ ...g, models: [...g.models.values()] })), errors };
}
