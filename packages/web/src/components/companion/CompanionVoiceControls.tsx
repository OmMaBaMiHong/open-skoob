import { PhoneOff } from "lucide-react";
import { IconButton } from "../ui/IconButton";
import type { useCompanionVoice } from "./use-companion-voice";

export function CompanionVoiceControls({ phase, error, end }: ReturnType<typeof useCompanionVoice>) {
  return <>
    {phase !== "idle" && <IconButton aria-label="结束语音" title="结束语音" onClick={end}><PhoneOff size={15} /></IconButton>}
    {error && <span className="companion-line companion-voice-error" role="alert">{error}</span>}
  </>;
}
