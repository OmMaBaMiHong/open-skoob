import { useEffect, useState } from "react";
import { readAuth } from "../lib/auth-storage";
import { fetchTemplateResources, type TemplateResourceCard, type TemplateResourceScope } from "../lib/template-resources";

/** The picker lists metadata for published versions; selection loads through the existing use API. */
export function useComposerTemplates(enabled: boolean) {
  const [items, setItems] = useState<TemplateResourceCard[]>([]);
  const [loading, setLoading] = useState(false), [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setLoading(true); setError(null);
    const scopes: TemplateResourceScope[] = readAuth() ? ["public", "mine"] : ["public"];
    Promise.all(scopes.flatMap(scope => (["agent", "setting"] as const).map(type => fetchTemplateResources(type, scope))))
      .then(results => {
        if (active) setItems([...new Map(results.flatMap(result => result.items)
          .filter(item => item.type !== "genre" && item.currentVersion !== null)
          .map(item => [item.assetId, item])).values()]);
      })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : "模板目录读取失败"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [enabled]);
  return { items, loading, error };
}
