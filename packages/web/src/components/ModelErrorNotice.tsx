import type { ReactNode } from "react";
import { AlertCircle } from "lucide-react";
import { modelErrorMessage } from "@skoob/core/model-error";
import { summarizeWorkflowError } from "../lib/workflow-error";

/** One inline error panel for model settings, composers and workflow execution. */
export function ModelErrorNotice({ error, title, children }: {
  readonly error: unknown; readonly title?: string; readonly children?: ReactNode;
}) {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const message = summarizeWorkflowError(modelErrorMessage(error));
  return <section className="st-result is-fail" role="alert">
    <AlertCircle size={15} aria-hidden="true" />
    <div className="model-error-body">
      {title && <div className="st-result-title">{title}</div>}
      <div className="st-result-meta">{message}</div>
      {raw && raw !== message && <details className="wb-error-details"><summary>查看错误详情</summary><pre>{raw}</pre></details>}
      {children}
    </div>
  </section>;
}
