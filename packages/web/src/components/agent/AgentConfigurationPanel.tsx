import { useId, type ReactNode } from "react";
import { Settings2 } from "lucide-react";
import { Button } from "../ui/Button";
import "../../styles/agent-configuration.css";

export function AgentConfigurationToggle({ label, open, onToggle, controls }: {
  label: string; open: boolean; onToggle: () => void; controls: string;
}) {
  return <Button size="sm" pill onClick={onToggle} aria-expanded={open} aria-controls={controls}><Settings2 size={14} />{label}</Button>;
}

/** The simulation cockpit uses this card, controls and expandable settings. */
export function AgentConfigurationPanel({ title,summary,actions,open,onToggle,label = "配置",className = "",id,ariaLabel,running,settings,footer,children }: {
  title: ReactNode;summary?: ReactNode;actions?: ReactNode;open: boolean;onToggle: () => void;label?: string;className?: string;
  id?: string;ariaLabel: string;running?: boolean;settings?: ReactNode;footer?: ReactNode;children?: ReactNode;
}) {
  const settingsId=useId();
  return <section id={id} aria-label={ariaLabel} className={`agent-configuration${running ? " is-running" : ""} ${className}`}>
    <header className={`agent-configuration-head${open || children ? " has-content" : ""}`}>
      <div className="agent-configuration-heading"><div className="live-title">{title}</div>{summary && <div className="agent-configuration-summary">{summary}</div>}</div>
      <div className="agent-configuration-actions">
        <AgentConfigurationToggle label={label} open={open} onToggle={onToggle} controls={settingsId} />{actions}
      </div>
    </header>
    {open && <div id={settingsId} className="agent-configuration-expanded"><div className="agent-configuration-settings">{settings}</div>{footer && <footer className="agent-configuration-footer">{footer}</footer>}</div>}
    {children}
  </section>;
}
