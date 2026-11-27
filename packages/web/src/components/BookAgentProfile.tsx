import { AgentDossier } from "./agent/AgentDossier";

/** One UID-based profile reader for novel workspaces. */
export function BookAgentProfile({ uid, name, onClose }: { uid: string; name: string; onClose: () => void }) {
  return <AgentDossier uid={uid} name={name} onClose={onClose} />;
}
