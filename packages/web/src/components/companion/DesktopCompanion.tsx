import { useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { MessageSquare, X } from "lucide-react";
import { usePersonalBots } from "../../hooks/use-personal-bots";
import { readAuth } from "../../lib/auth-storage";
import { uiShellHref } from "../../lib/ui-shell";
import { IconButton } from "../ui/IconButton";
import { buttonClass } from "../ui/Button";
import { CompanionPicture } from "./CompanionCover";
import { CompanionVoiceControls } from "./CompanionVoiceControls";
import { getCompanionVoiceTransport } from "./companion-voice-transport";
import { useCompanionVoice } from "./use-companion-voice";
import { companionPortrait, companionProfile, companionSkins, configuredCompanionArtwork, resolveCompanionProfile, saveDesktopCompanionPreferences, useCompanionMedia,
  useDesktopCompanionPreferences, useSavedCompanion } from "./companion-preferences";

export function DesktopCompanion() {
  const preference = useDesktopCompanionPreferences();
  const ownerId = readAuth()?.userId;
  const stored = useSavedCompanion(ownerId, preference.visible ? preference.subjectId : "");
  const library = useCompanionMedia(ownerId, stored?.agentUid);
  const settings = resolveCompanionProfile(companionProfile(preference, preference.subjectId), stored);
  const profile = { ...settings, voice: settings.voice ?? library?.defaultVoice };
  const portrait = companionPortrait(library, profile.portraitMediaId);
  const art = configuredCompanionArtwork(profile, portrait);
  const [failed, setFailed] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const { view } = usePersonalBots(Boolean(ownerId && preference.visible && preference.subjectId && art));
  const bot = view?.bots.find(candidate => candidate.id === preference.subjectId && candidate.enabled);
  if (!ownerId || !preference.visible || !art || failed === art.image || !bot || dismissed) return null;

  return <Companion key={`${ownerId}:${bot.id}`} bot={bot} ownerId={ownerId} profile={profile} art={art}
    artworkLabel={portrait?.image === art.image ? bot.name : companionSkins[profile.skin].label}
    onArtworkError={() => setFailed(art.image)} onDismiss={() => {
      try { saveDesktopCompanionPreferences(ownerId, { ...preference, visible: false }); }
      catch { setDismissed(true); }
    }} />;
}

function Companion({ bot, ownerId, profile, art, artworkLabel, onArtworkError, onDismiss }: {
  bot: { id: string; name: string };
  ownerId: string;
  profile: ReturnType<typeof companionProfile>;
  art: NonNullable<ReturnType<typeof configuredCompanionArtwork>>;
  artworkLabel: string;
  onArtworkError: () => void;
  onDismiss: () => void;
}) {
  const { search } = useLocation();
  const transport = useMemo(getCompanionVoiceTransport, []);
  const voice = useCompanionVoice(transport, bot.id, profile.voice);
  const chat = uiShellHref(voice.sessionId ? `/agent/${encodeURIComponent(voice.sessionId)}` : "/agent", search);
  const chatState = voice.sessionId ? undefined : { selectedBot: { id: bot.id, name: bot.name, ownerId, greeting: profile.line } };
  const status = { idle: profile.line, starting: "准备语音…", listening: "正在听", transcribing: "正在识别…",
    waiting: "正在回复", speaking: "正在说话" }[voice.phase];
  const action = voice.phase === "idle" ? `与${bot.name}语音聊天`
    : voice.canInterrupt ? "打断回复并说话" : `结束与${bot.name}的语音聊天`;
  const picture = <CompanionPicture art={art} label={artworkLabel} onError={onArtworkError} />;
  return <aside className="desktop-companion" aria-label={`${bot.name}桌宠`}>
    <header className="companion-controls">
      {transport && <Link className={buttonClass({ size: "sm", variant: "ghost" }, "companion-chat-link")}
        to={chat} state={chatState} aria-label={`与${bot.name}文字聊天`} title="文字聊天">
        <MessageSquare size={15} aria-hidden="true" />
      </Link>}
      <CompanionVoiceControls {...voice} />
      <IconButton aria-label="收起桌宠" title="收起桌宠" onClick={onDismiss}><X size={14} /></IconButton>
    </header>
    {transport ? <>
      {status && <span className="companion-line" role="status">{status}</span>}
      <button className="companion-voice-art" type="button" aria-label={action} title={action}
        data-phase={voice.phase} onClick={voice.activate} onKeyDown={event => { if (event.key === "Escape") voice.end(); }}>
        {picture}
      </button>
    </> : <Link to={chat} state={chatState} aria-label={`与${bot.name}聊天`}>
      {profile.line && <span className="companion-line">{profile.line}</span>}
      {picture}
    </Link>}
  </aside>;
}
