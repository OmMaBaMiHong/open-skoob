import { useEffect, useRef, useState } from "react";
import type { SkillInfo } from "../lib/api";
import { skillMedia } from "./SkillMedia";

/** Native skill previews show one case, preferring video to its duplicate poster. */
export function skillPreviewCases(skill: SkillInfo) {
  const media = skillMedia(skill);
  const available = media.gallery.filter(item => item.url);
  const videos = available.filter(item => item.type === "video");
  const images = available.filter(item => item.type === "image" && !videos.some(video =>
    (item.objectKey && video.posterKey === item.objectKey) || (item.url && video.posterUrl === item.url)));
  return [...videos, ...images].length ? [...videos, ...images]
    : media.image ? [{ type: "image" as const, url: media.image }] : [];
}

export function SkillCasePreview({ skill }: { skill: SkillInfo }) {
  const cases = skillPreviewCases(skill), [index, setIndex] = useState(0);
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  const selected = cases[index] ?? cases[0], player = useRef<HTMLVideoElement>(null);
  useEffect(() => { setFailed(false); const current = player.current; return () => { current?.pause(); }; }, [selected?.url, attempt]);
  if (!selected) return null;
  return <div className="production-skill-case">
    <figure>
      <div className="production-skill-case__frame">
        {failed ? <p role="alert">案例暂时无法加载。<button onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>重新加载</button></p>
          : selected.type === "video" ? <video key={`${selected.url}:${attempt}`} ref={player} className="production-skill-case__media" src={selected.url} poster={selected.posterUrl} controls playsInline preload="metadata" onError={() => setFailed(true)} />
            : <img key={`${selected.url}:${attempt}`} className="production-skill-case__media" src={selected.url} alt={`${skill.name}案例 ${index + 1}`} onError={() => setFailed(true)} />}
      </div>
      {skill.presentation?.attribution && <figcaption>{skill.presentation.attribution.url
        ? <a href={skill.presentation.attribution.url} target="_blank" rel="noreferrer">{skill.presentation.attribution.label}</a>
        : skill.presentation.attribution.label}</figcaption>}
    </figure>
    {cases.length > 1 && <nav className="production-skill-case__navigation" aria-label="技能案例">{cases.map((item, itemIndex) => <button key={`${item.url}:${itemIndex}`} aria-pressed={index === itemIndex} onClick={() => { setFailed(false); setIndex(itemIndex); }}>案例{itemIndex + 1}</button>)}</nav>}
  </div>;
}
