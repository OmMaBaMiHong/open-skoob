import { Monitor, Moon, Sun } from "lucide-react";
import { useTheme, type ThemePreference } from "../hooks/use-theme";
import { useI18n } from "../i18n";

/** The same explicit preference control in the app, website and docs. */
export function ThemeSelect({ className = "" }: { className?: string }) {
  const { preference, setTheme } = useTheme();
  const { t } = useI18n();
  const Icon = preference === "dark" ? Moon : preference === "light" ? Sun : Monitor;
  return <label className={`theme-select ${className}`}>
    <Icon size={15} aria-hidden="true" />
    <select aria-label={t("layout.theme")} value={preference} onChange={event => setTheme(event.target.value as ThemePreference)}>
      <option value="system">{t("layout.theme_system")}</option>
      <option value="light">{t("layout.theme_light")}</option>
      <option value="dark">{t("layout.theme_dark")}</option>
    </select>
  </label>;
}
