import { useEffect, useRef, useState } from "react";
import { ImageIcon, Play } from "lucide-react";
import type { SkillInfo } from "../lib/api";

export function skillMedia(skill: SkillInfo) {
  const gallery = skill.presentation?.media ?? [];
  const imageCandidates = [
    ...(skill.coverUrl ? [{ type: "image" as const, url: skill.coverUrl }] : []),
    ...gallery.filter(media => media.type === "image" && media.url),
    ...gallery.filter(media => media.type === "video" && media.posterUrl).map(media => ({
      type: "image" as const, url: media.posterUrl!, objectKey: media.posterKey,
    })),
  ].filter((media, index, items) => {
    return Boolean(media.url) && items.findIndex(candidate => candidate.url === media.url
      || Boolean(candidate.objectKey && media.objectKey && candidate.objectKey === media.objectKey)) === index;
  });
  return { image: imageCandidates[0]?.url, imageCandidates,
    video: gallery.find(media => media.type === "video" && media.url), gallery };
}

/** The same saved preview media is used in the gallery and skill details. */
export function SkillMedia({ skill, active = false, onRatio }: { skill: SkillInfo; active?: boolean; onRatio?(ratio: number): void }) {
  const media = skillMedia(skill), video = useRef<HTMLVideoElement>(null);
  const mediaKey = JSON.stringify([skill.id, media.imageCandidates.map(item => item.url), media.video?.url]);
  const [imageState, setImageState] = useState({ key: "", index: 0 });
  const [videoState, setVideoState] = useState({ key: "", failed: false, ready: false });
  const imageIndex = imageState.key === mediaKey ? imageState.index : 0;
  const image = media.imageCandidates[imageIndex]?.url;
  const clip = videoState.key === mediaKey && videoState.failed ? undefined : media.video;
  const clipReady = videoState.key === mediaKey && videoState.ready;
  const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  const videoActive = active && !reducedMotion;
  useEffect(() => {
    setImageState({ key: mediaKey, index: 0 });
    setVideoState({ key: mediaKey, failed: false, ready: (video.current?.readyState ?? 0) >= 2 });
  }, [mediaKey]);
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    if (videoActive) void element.play().catch(() => {});
    else element.pause();
  }, [videoActive, media.video?.url]);
  const hasDeclaredMedia = media.imageCandidates.length > 0 || Boolean(media.video?.url);
  return <>
    {image && <img key={image} className="skill-media__image" src={image} alt={skill.name} loading="lazy" onLoad={event => onRatio?.(event.currentTarget.naturalWidth / event.currentTarget.naturalHeight)} onError={() => setImageState(current => ({ key: mediaKey, index: Math.min((current.key === mediaKey ? current.index : 0) + 1, media.imageCandidates.length) }))} />}
    {clip?.url && <video key={clip.url} ref={video} className={`skill-media__video${image ? " has-poster" : ""}${videoActive && (!image || clipReady) ? " is-active" : ""}`} src={clip.url} poster={clip.posterUrl} preload={image ? "none" : "auto"} muted playsInline loop aria-hidden="true" onLoadedData={event => { setVideoState({ key: mediaKey, failed: false, ready: true }); if (!image) onRatio?.(event.currentTarget.videoWidth / event.currentTarget.videoHeight); }} onError={() => setVideoState({ key: mediaKey, failed: true, ready: false })} />}
    {clip && <span className="skill-media__video-badge"><Play size={13} fill="currentColor" />视频案例</span>}
    {!image && !clip && <span className="skill-media__empty" role="status"><ImageIcon size={28} /><span>{hasDeclaredMedia ? "案例暂时无法加载" : "待添加案例封面"}</span></span>}
  </>;
}
