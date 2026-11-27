/**
 * DeconShareButton —— 拆书资产的分享按钮（属主可见）。
 * 弹窗本体在 DeconShareDialog（拆书列表条目菜单共用同一个）。
 */
import { useState } from "react";
import { Share2 } from "lucide-react";
import { DeconShareDialog } from "./DeconShareDialog";
import { Button } from "./ui/Button";

export function DeconShareButton({ slug, title }: {
  slug: string;
  title: string;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <Button variant="ghost" size="sm" onClick={() => setOpen(true)} title="生成免登录的分享链接与海报">
      <Share2 size={14} />分享
    </Button>
    <DeconShareDialog slug={slug} title={title} open={open} onClose={() => setOpen(false)} />
  </>;
}
