import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { DeconstructionLayout } from "./DeconstructionLayout";

export function DeconstructionPreparation({ title, children, assistant, readingRequest = 0 }: {
  title: string; children: ReactNode; assistant: ReactNode; readingRequest?: number;
}) {
  return <div className="dcw dcw-preparation">
    <header className="dcw-top"><Link to="/deconstruction">我的拆书</Link><h1 className="dcw-title">拆书工作台</h1></header>
    <DeconstructionLayout contentKey="preparation" assistantRequest={1} readingRequest={readingRequest}>
      <aside className="dcw-side"><h2>{title}</h2><p>原文、拆解要求和任务进度都在这里承接。</p></aside>
      <main className="dcw-stage">{children}</main>
      {assistant}
    </DeconstructionLayout>
  </div>;
}
