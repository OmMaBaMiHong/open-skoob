import type {ReactNode} from "react";
import {X} from "lucide-react";
import {OverlayPortal} from "../OverlayPortal";
import {Button} from "../ui/Button";
import {useProductionDialogLifecycle} from "../../hooks/use-production-dialog-lifecycle";
import "../../styles/production-dialog.css";
/** Existing production modal surface, shared by library organisation and explicit publication. */
export function ProductionLibraryDialog({title,children,onClose,onSubmit,pending,error,className,submitLabel="保存",submitDisabled=false}:{title:string;children:ReactNode;onClose():void;onSubmit?(form:HTMLFormElement):void;pending?:boolean;error?:string;className?:string;submitLabel?:string;submitDisabled?:boolean}){
  useProductionDialogLifecycle(onClose,Boolean(pending));
  return <OverlayPortal><div className="production-dialog-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget&&!pending)onClose();}}><form className={['production-create-dialog', 'production-use-project-dialog', className].filter(Boolean).join(' ')} role="dialog" aria-modal="true" aria-label={title} onSubmit={event=>{event.preventDefault();onSubmit?.(event.currentTarget);}}>
    <header><h2>{title}</h2><Button type="button" autoFocus variant="ghost" disabled={pending} aria-label="关闭" onClick={onClose}><X size={18}/></Button></header>
    {children}{error&&<p role="alert" className="production-library-error">{error}</p>}
    {onSubmit&&<footer><Button type="button" variant="secondary" disabled={pending} onClick={onClose}>取消</Button><Button type="submit" disabled={pending||submitDisabled}>{pending?"保存中…":submitLabel}</Button></footer>}
  </form></div></OverlayPortal>;
}
