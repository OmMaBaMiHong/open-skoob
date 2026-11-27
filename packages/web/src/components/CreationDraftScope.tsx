import { useState, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";

/** A new creation entry owns its draft before a server session exists.
 * Keep the identity on this history entry so reload/back restores this draft,
 * while another entry (even for the same idea) starts independently. */
export function CreationDraftScope({ children }: { children: (id: string) => ReactNode }) {
  const location = useLocation();
  const [newId] = useState(() => crypto.randomUUID());
  const id = location.state?.creationDraftId;
  if (typeof id !== "string" || !id) {
    return <Navigate to={{ pathname: location.pathname, search: location.search, hash: location.hash }}
      replace state={{ ...location.state, creationDraftId: location.key === "default" ? newId : location.key }} />;
  }
  return children(id);
}
