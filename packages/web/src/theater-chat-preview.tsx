import { useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { useAgentConversation } from "./hooks/use-agent-conversation";
import { emptyGeneralAgentState, receiveGeneralEvent } from "./lib/general-agent-state";
import type { PublicEvent } from "./lib/general-agent-contracts";
import { ChatWindow } from "./components/simulation/ChatWindow";
import { SIX_AGENTS } from "./types/agents";
import { hueOf, type TheaterSession, type TheaterMessage } from "./lib/sim-theater";
import "./styles/tokens.css";
import "./styles/global.css";
import "./styles/general-agent.css";

function Preview() {
  const [kind, setKind] = useState<TheaterSession["kind"]>("masters");
  const [dark, setDark] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<TheaterMessage[]>([
    { id: "one", sessionId: "demo", senderId: "planner", senderName: "规划师", kind: "agent", content: "我先梳理创作方向。\n\n**这次的核心冲突**\n\n- 主角被迫离开故乡\n- 在新城市寻找旧案的线索\n\n六师的讨论和章节群使用同一消息组件。", action: "", round: -1, ts: Date.now() },
    { id: "two", sessionId: "demo", senderId: "me", senderName: "我", kind: "user", content: "把悬念留在章节末尾。", action: "", round: -1, ts: Date.now() },
    { id: "three", sessionId: "demo", senderId: "other", senderName: "合作者", kind: "user", content: "我补充一个线索：信封里只有一枚旧钥匙。", action: "", round: -1, ts: Date.now() },
    { id: "four", sessionId: "demo", senderId: "writer", senderName: "执笔师", kind: "agent", content: "他握住钥匙，冰冷的齿纹压在掌心。门后有人轻轻咳了一声。", action: "", round: -1, ts: Date.now() },
    { id: "five", sessionId: "demo", senderId: "system", senderName: "剧场", kind: "system", content: "本步内容已生成，等待审阅。", action: "", round: -1, ts: Date.now() },
  ]);
  const controller=useAgentConversation({session:{kind:"session",sessionId:null}});
  let state=emptyGeneralAgentState("preview");messages.forEach((message,index)=>{state=receiveGeneralEvent(state,{type:"message",payload:{messageId:message.id,role:message.kind === "user" ? "user" : "assistant",parts:[{type:"text",text:message.content}],sender:{id:message.senderId,name:message.senderName},presentation:{kind:message.kind},final:true},sessionId:"preview",runId:"preview",eventId:message.id,seq:index+1,createdAt:new Date().toISOString()} as PublicEvent);});
  const members = SIX_AGENTS.map(a => ({ id: a.role, name: a.name, fullName: a.name, hue: hueOf(a.role), agentType: a.backendAgent, plotWeight: 0, speeches: 0, status: "online" as const, bio: a.responsibility }));
  const session: TheaterSession = { id: kind, kind, name: kind === "masters" ? "六师 · 创作编排" : kind === "direct" ? "执笔师" : "第 3 章 · 场景预演", stage: "chapter_write", chapter: null, rounds: 0, members: kind === "direct" ? members.filter(m => m.id === "writer") : members, messages, lastMessage: null, unread: 0, lastSeq: 0, startedAt: 0, updatedAt: 0 };
  return <div data-theme={dark ? "dark" : "light"} style={{ height: "100dvh", background: "var(--bg)", color: "var(--text)", display: "flex", flexDirection: "column" }}>
    <nav style={{ padding: 12, display: "flex", gap: 8, flexWrap: "wrap" }} aria-label="演示控件"><span>组件演示数据 · 非生产记录</span>{(["masters", "round", "direct"] as const).map(k => <button className="sim-mode" key={k} onClick={() => setKind(k)}>{k === "masters" ? "六师群" : k === "round" ? "章节群" : "单聊"}</button>)}<button className="sim-mode" onClick={() => { setDark(!dark); document.documentElement.dataset.theme = dark ? "light" : "dark"; }}>切换深浅色</button><button className="sim-mode" onClick={() => setError("模型暂不可用，草稿已保留，请稍后重试。")}>失败状态</button></nav>
    <ChatWindow session={session} messages={messages} userMode="participate" live={false} sending={false} loading={false} bookId={null} me={{ id: "me", name: "我", hue: 208 }} conversation={{...controller,state,error}} composerOptions={{disabled:true}} onModeChange={() => {}} onOpenProfile={() => {}} onChat={() => {}} error={error} onDismissError={() => setError(null)} />
  </div>;
}
createRoot(document.getElementById("root")!).render(<MemoryRouter><Preview /></MemoryRouter>);
