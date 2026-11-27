import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AudioLines, ChevronRight } from "lucide-react";
import type { SoulBotOption } from "../../../../engine-contracts/src/soul";
import { readAuth } from "../../lib/auth-storage";
import { Button, buttonClass } from "../ui/Button";
import { ProductionVoicePicker } from "../production/ProductionVoiceLibrary";
import { ProductionLibraryDialog } from "../production/ProductionLibraryDialog";
import { CompanionCover } from "./CompanionCover";
import "../../styles/companion-portrait-library.css";
import {
  companionArtwork, companionPortrait, companionProfile, companionSkinIds, companionSkins, configuredCompanionArtwork,
  readCompanionArtwork, readDesktopCompanionPreferences, readSavedCompanion, saveDesktopCompanionPreferences,
  resolveCompanionProfile, saveCompanionProfile, useSavedCompanion, useCompanionMedia,
  type CompanionProfile, type DesktopCompanionPreferences, useDesktopCompanionPreferences,
} from "./companion-preferences";

export function CompanionPreferences({ bot }: { bot?: Pick<SoulBotOption, "id" | "name" | "enabled"> & Partial<Pick<SoulBotOption, "subject">> }) {
  const ownerId = readAuth()?.userId;
  const preference = useDesktopCompanionPreferences();
  const [loaded, setLoaded] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [savingLine, setSavingLine] = useState(false);
  const [error, setError] = useState("");
  const [voicePicker, setVoicePicker] = useState(false);
  const [skinPicker, setSkinPicker] = useState(false);
  const [lineDraft, setLineDraft] = useState<string>();
  const pending = useRef<Promise<void>>(Promise.resolve());
  const fileInput = useRef<HTMLInputElement>(null);
  const subjectId = bot?.id ?? "";
  const saved = useSavedCompanion(ownerId, subjectId);
  const isCharacter = bot?.subject?.namespace === "agent" || Boolean(saved?.agentUid);
  const profile = resolveCompanionProfile(companionProfile(preference, subjectId), saved);
  const latestProfile = useRef(profile);
  latestProfile.current = profile;
  const library = useCompanionMedia(ownerId, saved?.agentUid);
  const portrait = companionPortrait(library, profile.portraitMediaId);
  const art = configuredCompanionArtwork(profile, portrait);
  const isCharacterArt = Boolean(art && portrait?.image === art.image);
  const skin = companionSkins[profile.skin];
  const visible = preference.visible && preference.subjectId === subjectId;
  if (!ownerId) return null;
  const save = (next: DesktopCompanionPreferences) => {
    try { saveDesktopCompanionPreferences(ownerId, next); setError(""); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "本机形象保存失败。"); }
  };
  const configure = (change: Partial<CompanionProfile>) => {
    const task = pending.current.catch(() => {}).then(async () => {
      const current = readDesktopCompanionPreferences(ownerId);
      const local = companionProfile(current, subjectId);
      const base = subjectId && !saved ? resolveCompanionProfile(local, await readSavedCompanion(subjectId)) : latestProfile.current;
      const next = { ...base, artworks: local.artworks, ...change };
      if (subjectId) await saveCompanionProfile(ownerId, subjectId, next);
      latestProfile.current = next;
      const latest = readDesktopCompanionPreferences(ownerId);
      save({ ...latest, profiles: { ...latest.profiles, [subjectId]: next } });
    });
    pending.current = task;
    return task;
  };
  const reportError = (cause: unknown) => setError(cause instanceof Error ? cause.message : "桌宠设置保存失败。");

  return <section id="desktop-companion" className="companion-appearance" aria-label="桌宠设置">
    <figure className="bot-surface bot-portrait" aria-label="形象预览">
      <CompanionCover name={bot?.name ?? "桌宠"} art={art} animated onLoad={() => setLoaded(art?.image ?? null)} />
      <figcaption className="bot-portrait-caption">
        <header className="bot-line">
          <strong>{art ? (isCharacterArt ? bot?.name : skin.label) : "未设置形象"}</strong>
          {!isCharacterArt && art && !profile.artworks[profile.skin] && <a className="bot-meta" href={skin.source} target="_blank" rel="noreferrer">{skin.credit}</a>}
        </header>
        <section className="bot-actions" aria-label="形象操作">
          <Button size="sm" onClick={() => setSkinPicker(true)}>桌宠皮肤</Button>
          {saved?.agentUid && (profile.portraitMode !== "character" || profile.portraitMediaId) &&
            <Button size="sm" variant="ghost" onClick={() => {
              void configure({ portraitMode: "character", portraitMediaId: undefined }).catch(reportError);
            }}>跟随角色主形象</Button>}
          <Button size="sm" variant="ghost" disabled={uploading} onClick={() => fileInput.current?.click()}>本机图片</Button>
          <input ref={fileInput} type="file" aria-label="本机图片" hidden accept="image/png,image/webp,image/jpeg,image/gif,image/avif" disabled={uploading}
            onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              setUploading(true);
              setError("");
              void readCompanionArtwork(file).then(artwork => {
                const current = readDesktopCompanionPreferences(ownerId);
                const latest = companionProfile(current, subjectId);
                return configure({ portraitMode: "preset", portraitMediaId: undefined, artworks: { ...latest.artworks, [profile.skin]: artwork } });
              }).catch(() => setError("无法打开这张图片。"))
                .finally(() => setUploading(false));
            }} />
        </section>
      </figcaption>
    </figure>
    <form className="bot-surface bot-profile-fields" onSubmit={event => {
      event.preventDefault();
      if (lineDraft === undefined || lineDraft === profile.line || savingLine) return;
      setSavingLine(true);
      void configure({ line: lineDraft }).then(() => setLineDraft(current => current === lineDraft ? undefined : current))
        .catch(reportError).finally(() => setSavingLine(false));
    }}>
      {bot && <section className="bot-line" aria-label="桌宠音色">
        <strong>音色</strong>
        {isCharacter ? <>
          <span>{profile.voice?.title ?? library?.defaultVoice?.title ?? "系统音色"}</span>
          {profile.voice && <Button size="sm" onClick={() =>
            void configure({ voice: undefined }).catch(reportError)}>跟随角色音色</Button>}
        </> : <Button size="sm" onClick={() => setVoicePicker(true)}>
          <AudioLines size={15} />{profile.voice?.title ?? "系统音色"}<ChevronRight size={15} />
        </Button>}
      </section>}
      <label className="tadm-field">开场台词<input value={lineDraft ?? profile.line}
        onChange={event => setLineDraft(event.currentTarget.value)} /></label>
      <footer className="bot-actions">
        <Button type="submit" size="sm" variant="primary" disabled={savingLine || lineDraft === undefined || lineDraft === profile.line}>
          {savingLine ? "保存中…" : "保存台词"}
        </Button>
        <Button size="sm" disabled={uploading || (!visible && (!bot?.enabled || !art || loaded !== art.image))}
          onClick={() => {
            const profiles = { ...preference.profiles };
            if (preference.subjectId && !Object.hasOwn(profiles, preference.subjectId)) {
              profiles[preference.subjectId] = companionProfile(preference, preference.subjectId);
            }
            if (!Object.hasOwn(profiles, subjectId)) profiles[subjectId] = profile;
            save({ ...preference, subjectId, visible: !visible, profiles });
          }}>
          {visible ? "收起桌宠" : "显示浮窗"}
        </Button>
        {bot?.enabled && <Link className={buttonClass({ size: "sm", variant: "ghost" })} to="/agent"
          state={{ selectedBot: { id: bot.id, name: bot.name, ownerId, greeting: profile.line } }}>开始聊天</Link>}
      </footer>
      {error && <p className="tadm-error" role="alert">{error}</p>}
    </form>
    {voicePicker && bot && !isCharacter && <ProductionVoicePicker key={subjectId} ownerId={ownerId} title="选择桌宠音色" allowRecording={false}
      value={profile.voice ? `${profile.voice.assetId}|${profile.voice.version}` : ""}
      onChange={voice => { void configure({ voice }).catch(reportError); }} onClose={() => setVoicePicker(false)} clearLabel="使用系统音色" />}
    {skinPicker && <ProductionLibraryDialog title="桌宠皮肤" onClose={() => setSkinPicker(false)}>
      <ul className="companion-portrait-grid" aria-label="桌宠预设">{companionSkinIds.map(id => {
        const skinArt = companionArtwork({ skin: id, artworks: profile.artworks });
        return skinArt && <li key={id}><Button size="sm" variant="secondary"
          aria-pressed={profile.portraitMode === "preset" && !profile.portraitMediaId && id === profile.skin}
          onClick={() => {
            void configure({ skin: id, portraitMediaId: undefined, portraitMode: "preset" })
              .then(() => setSkinPicker(false)).catch(reportError);
          }}><img src={skinArt.still} alt="" />{companionSkins[id].label}</Button></li>;
      })}</ul>
    </ProductionLibraryDialog>}
  </section>;
}
