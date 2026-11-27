import { useState, type ReactNode } from "react";

/**
 * 顶栏社媒入口（2026-10-16 拍板图稿：左簇 = 自家生态，右簇 = 外部社媒，全部纯图标）。
 * 抖音 / X / 小红书的真实地址待老板提供，先落 "#" 占位；中转站与 GitHub 用现成地址。
 * 微信没有网页地址，悬停/聚焦弹二维码卡；二维码图放到 /brand/wechat-qr.png 即自动启用，
 * 缺图时显示明确的待配置占位，不放假码。
 */

const RELAY_URL = "https://gaotk.com";
const GITHUB_URL = "https://github.com/OmMaBaMiHong/open-skoob";
// 待老板提供：X 账号、小红书链接（抖音/微信无网页地址，走二维码悬浮卡）。
const X_URL = "#";
const XIAOHONGSHU_URL = "#";

/** 中转站标：品牌 S 形标原色渐变描边，不带卡片底（2026-10-16 老板要求：logo 只展示 logo 本体）。
 *  viewBox 收紧到描边外沿（路径 ±1.35），让 glyph 撑满画布，与其余品牌标同光学尺寸。 */
function RelayIcon() {
  return (
    <svg viewBox="2.6 2.4 19 19" fill="none" strokeWidth="2.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <defs>
        <linearGradient id="gaotk-brand" x1="4" y1="4" x2="20" y2="20" gradientUnits="userSpaceOnUse">
          <stop stopColor="#79F4BD" />
          <stop offset=".48" stopColor="#39D9E7" />
          <stop offset="1" stopColor="#3875F6" />
        </linearGradient>
      </defs>
      <g stroke="url(#gaotk-brand)">
        <path d="m19.25 7.65-2.55-3.2a1.33 1.33 0 0 0-1.03-.5H8.58c-.34 0-.67.13-.91.37L4.15 7.65c-.93.88-.6 1.52.65 2.3l9.55 5.97" />
        <path d="m4.75 16.35 2.55 3.2c.25.31.63.5 1.03.5h7.09c.34 0 .67-.13.91-.37l3.52-3.33c.93-.88.6-1.52-.65-2.3L9.65 8.08" />
      </g>
    </svg>
  );
}

function DouyinIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12.53.02C13.84 0 15.14.01 16.44 0c.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07Z" />
    </svg>
  );
}

function XIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z" />
    </svg>
  );
}

/** 二维码悬浮卡（微信/抖音共用）：悬停/键盘聚焦弹出；图缺失时显示待配置占位，不放假码。 */
function SocialQrPopover({ icon, title, image, imageAlt, caption, sub }: {
  icon: ReactNode; title: string; image: string; imageAlt: string; caption: string; sub: string;
}) {
  const [qrMissing, setQrMissing] = useState(false);
  return (
    <div className="app-social-qrhost">
      <button type="button" className="app-header-utility app-social-entry" title={title} aria-label={`${title}二维码`}>
        {icon}
      </button>
      <div className="app-social-qr" role="group" aria-label={`${title}二维码`}>
        <div className="app-social-qr-box">
          {qrMissing
            ? <span>二维码待配置</span>
            : <img src={image} alt={imageAlt} onError={() => setQrMissing(true)} />}
        </div>
        <p className="app-social-qr-cap">{caption}<span>{sub}</span></p>
      </div>
    </div>
  );
}

function WeChatQr() {
  return (
    <SocialQrPopover icon={<img src="/brand/wechat.svg" alt="" />} title="微信" image="/brand/wechat-qr.jpg"
      imageAlt="微信二维码：扫二维码，添加我为朋友"
      caption="微信扫码加我" sub="创作交流 · 商务合作" />
  );
}

/** 抖音：无网页主页，与微信同款二维码悬浮卡（抖音号 58660790791）。 */
function DouyinQr() {
  return (
    <SocialQrPopover icon={<img src="/brand/douyin.svg" alt="" className="app-douyin-mark" />} title="抖音" image="/brand/douyin-qr.jpg"
      imageAlt="抖音二维码：打开抖音搜索页扫一扫"
      caption="抖音扫码关注" sub="抖音号：58660790791" />
  );
}

/** 抽屉菜单里的 14px 小图标（社媒在窄屏的入口形态），尺寸由 CSS 控制。 */
export function HeaderSocialIcon({ name }: { name: "relay" | "douyin" | "x" | "xiaohongshu" }) {
  if (name === "relay") return <span className="app-social-drawer-icon"><RelayIcon /></span>;
  if (name === "douyin") return <span className="app-social-drawer-icon"><DouyinIcon /></span>;
  if (name === "x") return <span className="app-social-drawer-icon"><XIcon /></span>;
  return <img src="/brand/xiaohongshu.svg" alt="" width={14} height={14} />;
}

export function HeaderSocialLinks({ side }: { side: "left" | "right" }) {
  if (side === "left") {
    return (
      <div className="app-header-social">
        <a className="app-header-utility app-social-entry" href={RELAY_URL} target="_blank" rel="noreferrer noopener" title="OpenSkoob 中转站" aria-label="中转站">
          <RelayIcon />
        </a>
        <a className="app-header-utility app-social-entry app-header-github" href={GITHUB_URL} target="_blank" rel="noreferrer noopener" title="GitHub" aria-label="GitHub">
          <img className="app-github-mark" src="/brand/github-mark.svg" alt="" />
        </a>
      </div>
    );
  }
  return (
    <div className="app-header-social">
      <DouyinQr />
      <WeChatQr />
      <a className="app-header-utility app-social-entry" href={X_URL} target={X_URL === "#" ? undefined : "_blank"} rel="noreferrer noopener" title="X（Twitter）" aria-label="X">
        <img src="/brand/x.svg" alt="" className="app-x-mark" />
      </a>
      <a className="app-header-utility app-social-entry app-social-entry--xhs" href={XIAOHONGSHU_URL} target={XIAOHONGSHU_URL === "#" ? undefined : "_blank"} rel="noreferrer noopener" title="小红书" aria-label="小红书">
        <img src="/brand/xiaohongshu.svg" alt="" />
      </a>
      <span className="app-header-social-divider" aria-hidden="true" />
    </div>
  );
}
