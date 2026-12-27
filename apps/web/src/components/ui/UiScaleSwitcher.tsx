import { useI18n } from "../../i18n";
import { UI_SCALE_OPTIONS, useUiScale } from "../../uiScale";

/**
 * Accessible UI-scale switcher matching LanguageSwitcher / ThemeSwitcher
 * monochrome tokens. Switching scales the root font-size immediately
 * without restart.
 */
export function UiScaleSwitcher() {
  const { t: tr } = useI18n();
  const { scale, setScale } = useUiScale();
  return (
    <div
      role="radiogroup"
      aria-label={tr("Display & font size")}
      data-testid="ui-scale-switcher"
      className="inline-flex items-center gap-0.5 bg-transparent border border-subtle rounded-md p-0.5"
    >
      {UI_SCALE_OPTIONS.map((opt) => {
        const active = scale === opt.id;
        const label = tr(opt.label);
        return (
          <button
            key={opt.id}
            type="button"
            role="radio"
            aria-checked={active}
            aria-pressed={scale === opt.id}
            aria-label={label}
            title={label}
            data-testid={`ui-scale-${opt.id}`}
            onClick={() => setScale(opt.id)}
            className={`inline-flex items-baseline gap-1 px-2 py-1 max-md:min-h-10 max-md:items-center rounded-md text-[10px] transition-colors ${
              active
                ? "bg-accent text-accent-ink"
                : "text-ink-secondary hover:text-ink-primary hover:bg-hover"
            }`}
          >
            <span>{label}</span>
            <span className="opacity-60 text-[9px]">{opt.percent}%</span>
          </button>
        );
      })}
    </div>
  );
}
