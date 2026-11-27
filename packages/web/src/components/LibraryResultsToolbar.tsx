import type { ReactNode } from "react";
import { useI18n } from "../i18n";

export function LibraryResultsToolbar({ count, children }: { count: number; children?: ReactNode }) {
  const { t } = useI18n();
  return <header className="library-results-toolbar">
    <p className="page-count">{t("library.count", { count })}</p>
    {children}
  </header>;
}
