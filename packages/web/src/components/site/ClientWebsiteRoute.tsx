import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { fetchJson } from "../../lib/api";

/** Website-only links leave the local workbench; no second website is hosted locally. */
export function ClientWebsiteRoute() {
  const location = useLocation();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void fetchJson<{ cloudOrigin: string }>("/account/status", { signal: controller.signal })
      .then(status => { if (!controller.signal.aborted) window.location.assign(new URL(location.pathname + location.search + location.hash, status.cloudOrigin).href); })
      .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "官网暂时无法打开"); });
    return () => controller.abort();
  }, [location.pathname, location.search, location.hash]);
  return <p role={error ? "alert" : "status"}>{error || "正在打开官网…"}</p>;
}
