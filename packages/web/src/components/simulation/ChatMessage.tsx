import type { ReactNode } from "react";
import { SIX_AGENTS } from "../../types/agents";
import { AgentAvatar } from "./AgentAvatar";
import { AgentMarkdown } from "../agent/AgentMarkdown";
import { SIM_ACTION_LABELS } from "../../lib/sim-feed";
import { hueOf, shortName, type TheaterMessage, type TheaterMember } from "../../lib/sim-theater";

export interface ChatMessageProps {
  readonly message: TheaterMessage;
  readonly member?: Pick<TheaterMember, "id" | "name" | "hue"> & Partial<Pick<TheaterMember, "agentType" | "status" | "portraitUrl">>;
  readonly showHead?: boolean;
  readonly me?: { readonly id?: string; readonly name: string; readonly hue: number };
  readonly onOpenProfile?: (target: { kind: "agent"; name: string } | { kind: "user" }) => void;
  readonly children?: ReactNode;
  readonly footer?: ReactNode;
  readonly className?: string;
  readonly avatarUrl?: string;
}

function clock(ts: number): string {
  if (!ts) return "";
  return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** 所有聊天入口共用的消息行；业务产物通过 children/footer 保留。 */
export function ChatMessage({ message, member, showHead = true, me, onOpenProfile, children, footer, avatarUrl, className = "" }: ChatMessageProps) {
  if (message.kind === "system") return <div className={`sim-msg is-system ${className}`}><div className="sim-msg-system">{children ?? message.content}{footer}</div></div>;
  const own = message.kind === "user" && !!me && (message.senderId === me.id || message.senderId === "user");
  const master = message.kind === "agent" ? SIX_AGENTS.find(a => a.role === message.senderId || a.backendAgent === message.senderId || a.name === message.senderName) : undefined;
  const name = own ? me.name : member?.name ?? master?.name ?? shortName(message.senderName || message.senderId);
  const hue = own ? me.hue : member?.hue ?? hueOf(master?.role ?? (message.senderId || name));
  // Other users have no agent dossier; do not open the current user's profile for them.
  const target = own ? { kind: "user" as const } : message.kind === "agent" ? { kind: "agent" as const, name: member?.id ?? message.senderId } : null;
  const avatar = avatarUrl ? <img className="ga-msg-avatar-img" src={avatarUrl} alt={name} /> : <AgentAvatar name={name} identity={message.kind === "agent" ? message.senderId : undefined} hue={hue} isPerson={message.kind === "user"} portraitUrl={member?.portraitUrl} agentType={member?.agentType ?? master?.backendAgent} size="md" status={member?.status} />;
  const face = showHead ? target && onOpenProfile ? <button type="button" className="sim-msg-avatar is-clickable" onClick={() => onOpenProfile(target)} title={own ? `${name}（我的智能体）` : `${name} · 看档案`}>{avatar}</button> : <div className="sim-msg-avatar">{avatar}</div> : <div className="sim-msg-avatar" />;
  const label = SIM_ACTION_LABELS[message.action];
  // 私信是角色之间的暗线：剧场里用"只有导演看得到"的耳语样式
  const whisper = message.action === "send_dm" || message.action === "send_message";
  return <div className={`sim-msg ${own ? "is-user" : "is-agent"}${showHead ? "" : " is-cont"}${whisper ? " is-whisper" : ""} ${className}`.trim()} data-action={message.action || undefined}>
    {!own && face}
    <div className="sim-msg-main">
      {showHead && <div className="sim-msg-head">
        {own && <span className="sim-msg-time">{clock(message.ts)}</span>}
        <span className="sim-msg-name">{name}</span>
        {label && <span className="sim-msg-action">{whisper ? "私信 · 只有导演看得到" : label}</span>}
        {message.round >= 0 && <span className="sim-msg-round">第 {message.round} 轮</span>}
        {!own && <span className="sim-msg-time">{clock(message.ts)}</span>}
      </div>}
      {(children != null || message.content.trim()) && <div className="sim-msg-bubble">{children ?? (message.kind === "agent" ? <AgentMarkdown text={message.content} /> : message.content)}</div>}
      {footer}
    </div>
    {own && face}
  </div>;
}
