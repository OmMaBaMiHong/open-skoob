import type { ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { createResourceHref } from "../lib/create-resources";
import { LiquidSurface } from "./LiquidSurface";
import { DesktopTemplateCard, type DesktopBookTemplate, type TemplateSection } from "./DesktopTemplateCard";
import { DesktopAgentTeamCard } from "./DesktopAgentTeamCard";
import { DesktopDeskBrowseLink } from "./DesktopDeskAction";
import type { BookGraphPreview } from "../lib/book-graph-preview";
import "../styles/creation-desk.css";

export function DesktopCreationOverview<T extends DesktopBookTemplate>({ brainPreview, templates, loading, error, onOpenTemplate, onUseTemplate, onPendingTemplate, useBusy, useError, onRetry }: {
  brainPreview: ReactNode;
  templates: readonly T[];
  loading: boolean; error: string | null;
  onOpenTemplate: (book: T, section: TemplateSection, preview: BookGraphPreview | null) => void;
  onUseTemplate: (book: T) => void; useBusy: string | null;
  onPendingTemplate: (book: T) => void;
  useError: { bookId: string; message: string; blocked: boolean } | null; onRetry: () => void;
}) {
  const { search } = useLocation();
  return <>
    <div className="desk-capabilities">
      <LiquidSurface active={false} className="desk-capability desk-brain"><div className="desk-brain-preview">{brainPreview}</div><DesktopDeskBrowseLink to={createResourceHref("hot", search)}>更多脑洞</DesktopDeskBrowseLink></LiquidSurface>
      <DesktopTemplateCard templates={templates} loading={loading} error={error} onOpen={onOpenTemplate} onUse={onUseTemplate} onPendingAction={onPendingTemplate} useBusy={useBusy} useError={useError} onRetry={onRetry} />
      <DesktopAgentTeamCard />
    </div>
  </>;
}
