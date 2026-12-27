import { Moon, Sun, MonitorCog } from "lucide-react";
import { useThemeMode, type ThemeModePreference } from "../../theme";
import { useI18n } from "../../i18n";

const OPTIONS: { value: ThemeModePreference; key: "themeDark" | "themeLight" | "themeSystem"; Icon: typeof Moon }[] = [
  { value: "dark", key: "themeDark", Icon: Moon },
  { value: "light", key: "themeLight", Icon: Sun },
  { value: "system", key: "themeSystem", Icon: MonitorCog },
];

/**
 * Accessible theme switcher (klanker#170 U16): Dark / White / System as a
 * radiogroup of monochrome pills. The active pill inverts (accent bg,
 * accent-ink fg) in both modes.
 */
export function ThemeSwitcher({ compact = false }: { compact?: boolean }) {
  const { preference, setPreference } = useThemeMode();
  const { t } = useI18n();
  return (
    <div
      role="radiogroup"
      aria-label={t("themeTitle")}
      className="inline-flex items-center gap-0.5 bg-transparent border border-subtle rounded-md p-0.5"
    >
      {OPTIONS.map(({ value, key, Icon }) => {
        const active = preference === value;
        const label = t(key);
        return (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={`${label} theme`}
            title={`${label} theme`}
            onClick={() => setPreference(value)}
            className={`inline-flex items-center gap-1 px-2 py-1 max-md:min-h-10 rounded-md text-[10px] transition-colors ${
              active
                ? "bg-accent text-accent-ink"
                : "text-ink-secondary hover:text-ink-primary hover:bg-hover"
            }`}
          >
            <Icon className="w-3.5 h-3.5" />
            {!compact && <span>{label}</span>}
          </button>
        );
      })}
    </div>
  );
}
