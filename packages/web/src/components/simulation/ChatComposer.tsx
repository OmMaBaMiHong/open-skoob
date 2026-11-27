/**
 * TheaterInputControls —— 导演参与方式与领域操作。
 *
 * 三种身份决定这句话怎么进上下文：围观（不能发）、参与（建议）、引导（指令）。
 * 默认围观——推演本来就是自动跑的，用户不介入时不该有个输入框逼他说话。
 * `@` 唤出在场角色，点名让谁回应。
 */
import { useState, useMemo } from "react";
import { Eye, MessageCircle, Compass, Loader2, AtSign, FastForward, Zap, Clapperboard } from "lucide-react";
import { AgentAvatar } from "./AgentAvatar";
import { USER_MODE_LABELS, type UserMode } from "../../types/simulation";
import type { TheaterMember } from "../../lib/sim-theater";

const MODES: ReadonlyArray<{ value: UserMode; icon: typeof Eye }> = [
  { value: "observe", icon: Eye },
  { value: "participate", icon: MessageCircle },
  { value: "guide", icon: Compass },
];

/** Theatre-specific participation controls. The shared agent panel owns input,
 * sending, attachments, model, execution, history and recovery. */
export function TheaterInputControls({ userMode, onModeChange, members, text, sending, eventMode, onEventModeChange, onMention, onAdvance, onEvent, onAutoplay, advancing = false, advanceLabel = "下一轮" }: {
  userMode: UserMode; onModeChange: (mode: UserMode) => void; members: ReadonlyArray<TheaterMember>; text: string; sending: boolean;
  eventMode: boolean; onEventModeChange: (next: boolean) => void; onMention: (name: string) => void;
  onAdvance?: () => void; onEvent?: boolean; onAutoplay?: (goal: string) => Promise<unknown>; advancing?: boolean; advanceLabel?: string;
}) {
  const readOnly = userMode === "observe", asEvent = eventMode && !!onEvent;
  const [showMentions, setShowMentions] = useState(false);
  const mentionable = useMemo(() => members.slice(0, 12), [members]);
  return <>      <div className="sim-composer-modes">
        {MODES.map(({ value, icon: Icon }) => (
          <button
            key={value}
            type="button"
            className={`sim-mode${userMode === value ? " is-active" : ""}`}
            onClick={() => onModeChange(value)}
          >
            <Icon size={11} /> {USER_MODE_LABELS[value]}
          </button>
        ))}
        {!readOnly && mentionable.length > 0 && (
          <button
            type="button"
            className="sim-mode sim-mode-at"
            onClick={() => setShowMentions((v) => !v)}
            title="点名让谁回应"
          >
            <AtSign size={11} /> 点名
          </button>
        )}
        {!readOnly && onAutoplay && (
          <button
            type="button"
            className="sim-mode"
            disabled={sending}
            onClick={() => { void onAutoplay(text.trim()); }}
            title="让他们自己演一段：场记每一拍决定谁说、什么时候收。输入框里写了字就当作这段戏的目标"
          >
            <Clapperboard size={11} /> 自演一段
          </button>
        )}
        {!readOnly && onEvent && (
          <button
            type="button"
            className={`sim-mode${asEvent ? " is-active" : ""}`}
            onClick={() => onEventModeChange(!eventMode)}
            title="投放剧情事件：不进聊天，直接进仿真——正在推演就下一轮发生"
          >
            <Zap size={11} /> 剧情事件
          </button>
        )}
        {/*
          推进按钮。演完这一场之后要往下走，从前只能退出剧场回工作台点「写下一章」——
          而人正看着这一场的结尾，最想做的就是接着往下。放在身份切换这一排，
          因为它和「我要怎么参与」是同一类操作：都决定下一步发生什么。
        */}
        {onAdvance && (
          <button
            type="button"
            className="sim-mode sim-mode-next"
            onClick={onAdvance}
            disabled={advancing}
            title={`${advanceLabel} —— 先跑场景预演，再据此成文`}
          >
            {advancing ? <Loader2 size={11} className="spin" /> : <FastForward size={11} />} {advanceLabel}
          </button>
        )}
      </div>

      {showMentions && !readOnly && (
        <div className="sim-mentions">
          {mentionable.map((m) => (
            <button key={m.id} type="button" className="sim-mention" onClick={() => { onMention(m.name); setShowMentions(false); }}>
              <AgentAvatar name={m.name} hue={m.hue} agentType={m.agentType} size="sm" />
              {m.name}
            </button>
          ))}
        </div>
      )}

</>;
}
