import type { ReactNode } from "react";
import { ModelErrorNotice } from "./ModelErrorNotice";

export function WorkflowError({ error, title, children }: { readonly error: string; readonly title?: string; readonly children?: ReactNode }) {
  return <ModelErrorNotice error={error} title={title}>{children}</ModelErrorNotice>;
}
