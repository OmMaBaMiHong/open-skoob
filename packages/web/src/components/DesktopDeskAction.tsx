import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Link, type LinkProps } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { Button, buttonClass } from "./ui/Button";
import type { DeskArtworkKind } from "./DesktopDeskArtwork";

// 动作只留文字 + 箭头：插画图形不再进按钮，避免每张卡都有一个橙色焦点
function ActionContent({ children }: { artwork?: DeskArtworkKind; children: ReactNode }) {
  return <><span className="desk-action-label">{children}</span><span className="desk-arrow-lens" aria-hidden="true"><ArrowRight size={16} /></span></>;
}
export function DesktopDeskAction({ artwork, children, className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { artwork: DeskArtworkKind }) {
  return <Button variant="secondary" size="sm" pill className={`desk-action ${className}`} {...props}><ActionContent artwork={artwork}>{children}</ActionContent></Button>;
}
export function DesktopDeskActionLink({ artwork, children, className = "", ...props }: LinkProps & { artwork: DeskArtworkKind }) {
  return <Link className={buttonClass({ variant: "secondary", size: "sm", pill: true }, `desk-action ${className}`)} {...props}><ActionContent artwork={artwork}>{children}</ActionContent></Link>;
}
export function DesktopDeskBrowseLink({ children, className = "", ...props }: LinkProps) {
  return <Link className={`desk-more ${className}`} {...props}><ActionContent>{children}</ActionContent></Link>;
}
