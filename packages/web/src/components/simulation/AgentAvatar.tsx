/**
 * AgentAvatar —— 智能体头像。
 *
 * 生成过画像就用画像。内置 Bot 在本机可用社区预览形象。
 * 其余情况用 SVG 模板（见 AvatarArt.tsx）——
 * 后者不是占位符而是**正经兜底**：原型按画像分类挑（主角像少年剑客、
 * 反派戴面具、导师是长须老者……），配色按名字哈希取，同一个人到哪个群都是
 * 同一张脸，且不依赖任何外部素材。
 *
 * 所以「没生成画像」不是一种缺失状态，不该显示空白或问号。
 */
import { AvatarArt } from "./AvatarArt";
import { builtInCompanionFor, FishAvatar } from "./FishAvatar";
import { usePortrait } from "./PortraitContext";
import { useState, type ReactNode } from "react";
import { localCompanionArtworkBase } from "../../lib/local-companion-artwork";
import type { AgentStatus } from "../../types/simulation";

interface AgentAvatarProps {
  readonly name: string;
  readonly identity?: string;
  readonly hue: number;
  /** 画像分类，决定挑哪个原型；没有画像时留空，按名字哈希取。 */
  readonly agentType?: string;
  readonly isPerson?: boolean;
  readonly size?: "sm" | "md" | "lg";
  readonly status?: AgentStatus;
  readonly title?: string;
  /**
   * 生成/上传的画像地址（短期签名）。
   *
   * 不传时按名字去上层的画像索引里查（见 PortraitContext）——头像出现在
   * 七八处，逐处传 prop 漏掉一处就是同一个人两张脸。显式传值优先，
   * 用于刚生成完、索引还没刷新的那一瞬。
   */
  readonly portraitUrl?: string | null;
  /** Optional, explicitly labeled role illustration in the writing-desk preview. Real portraits take priority. */
  readonly roleIllustration?: ReactNode;
}

export function AgentAvatar({
  name, identity, hue, agentType, isPerson, size = "md", status, title, portraitUrl, roleIllustration,
}: AgentAvatarProps) {
  const fromIndex = usePortrait(name, identity);
  const portrait = portraitUrl ?? fromIndex;
  const [failedPortrait, setFailedPortrait] = useState<string | null>(null);
  const showPortrait = portrait && portrait !== failedPortrait;
  const companion = isPerson ? undefined : builtInCompanionFor(name);
  const companionBase = companion ? localCompanionArtworkBase(companion === "whale" ? "bluefish" : companion) : undefined;
  const [failedCompanion, setFailedCompanion] = useState<string>();
  const showCompanion = companionBase && companionBase !== failedCompanion;
  const avatarArt = showCompanion
    ? <FishAvatar character={companion} assetBase={companionBase} onError={() => setFailedCompanion(companionBase)} />
    : <AvatarArt name={name} hue={hue} {...(agentType ? { agentType } : {})} />;
  return (
    <span
      className={`sim-avatar sim-avatar-${size}${status ? ` is-${status}` : ""}`}
      title={title ?? name}
      data-portrait-source={showPortrait ? "portrait" : roleIllustration ? "role-example" : showCompanion ? "companion" : "avatar-art"}
    >
      {showPortrait
        ? <img className="sim-avatar-img" src={portrait} alt={name} loading="lazy" onError={() => setFailedPortrait(portrait)} />
        : roleIllustration ?? avatarArt}
      {status && <i className={`sim-avatar-dot is-${status}`} />}
    </span>
  );
}
