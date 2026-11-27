import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { DeconstructionConversation } from "../components/agent/DeconstructionChat";
import { DeconstructionPreparation } from "../components/agent/DeconstructionPreparation";
import { DeconstructionResource, type DeconstructionResourceRef } from "../components/agent/DeconstructionResource";
import { useAgentConversation } from "../hooks/use-agent-conversation";
import { useAgentDestination } from "../hooks/use-agent-destination";
import { destinationPath } from "../lib/agent-navigation";

export function DeconstructionSessionPage() {
  const { sessionId } = useParams<{ sessionId: string }>(), navigate = useNavigate();
  const conversation = useAgentConversation({ session: { kind: "session", sessionId: sessionId ?? null } });
  const [resource, setResource] = useState<DeconstructionResourceRef | null>(null), [readingRequest, setReadingRequest] = useState(0);
  const destinations = Object.values(conversation.state?.tools ?? {}).filter(tool => tool.status === "succeeded" && tool.destination?.kind === "deconstruction");
  useAgentDestination({ sessionId, state: conversation.state, connection: conversation.connection,
    accept: destination => destination.kind === "deconstruction",
    onDestination: (_callId, destination) => navigate(destinationPath(destination), { replace: true }) });
  return <DeconstructionPreparation title={conversation.state?.attachments[0]?.filename ?? "准备拆书"} readingRequest={readingRequest}
    assistant={<DeconstructionConversation title={conversation.state?.attachments[0]?.filename ?? "待确认书籍"} conversation={conversation}
      onOpenResource={selection => { setResource(selection); setReadingRequest(value => value + 1); }} />}>
    {resource ? <DeconstructionResource selection={resource} onClose={() => setResource(null)} /> : <section aria-label="拆书准备">
      <h2>拆书准备</h2><p>可以在助手中查看消息、补充要求和打开原文。确认书籍后，这里会显示拆书目录与产物。</p>
      {destinations.map(tool => <Link key={`${tool.runId}:${tool.callId}`} to={destinationPath(tool.destination!)} replace>查看拆书进度与报告</Link>)}
    </section>}
  </DeconstructionPreparation>;
}
