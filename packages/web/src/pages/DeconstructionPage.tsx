import { lazy, Suspense } from "react";
import { useParams } from "react-router-dom";
import { DeconstructionRecordList } from "../components/DeconstructionRecordList";

const DeconstructionDetail = lazy(() => import("./DeconstructionDetail"));

export function DeconstructionPage() {
  const { slug } = useParams<{ slug: string }>();
  return slug ? <Suspense fallback={<div className="dc-loading" role="status">正在读取拆书详情…</div>}>
    <DeconstructionDetail key={slug} slug={slug} />
  </Suspense> : <DeconstructionRecordList />;
}
