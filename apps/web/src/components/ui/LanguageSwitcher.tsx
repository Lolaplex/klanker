import { Globe } from "lucide-react";
import { useI18n, type LanguageSetting } from "../../i18n";

const OPTIONS: { value: LanguageSetting; key: "languageAuto" | "languageEn" | "languageDe" }[] = [
  { value: "auto", key: "languageAuto" },
  { value: "en", key: "languageEn" },
  { value: "de", key: "languageDe" },
];

/**
 * Accessible language switcher matching ThemeSwitcher and Dumbo's i18n
 * (System Auto / English / Deutsch). Switching updates the UI immediately
 * without restart.
 */
export function LanguageSwitcher() {
  const { preference, setPreference, t } = useI18n();
  return (
    <div
      role="radiogroup"
      aria-label={t("languageTitle")}
      data-testid="language-switcher"
      className="inline-flex items-center gap-0.5 bg-transparent border border-subtle rounded-md p-0.5"
    >
      {OPTIONS.map(({ value, key }) => {
        const active = preference === value;
        const label = t(key);
        return (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={label}
            title={label}
            data-testid={`language-option-${value}`}
            onClick={() => setPreference(value)}
            className={`inline-flex items-center gap-1 px-2 py-1 max-md:min-h-10 rounded-md text-[10px] transition-colors ${
              active
                ? "bg-accent text-accent-ink"
                : "text-ink-secondary hover:text-ink-primary hover:bg-hover"
            }`}
          >
            {value === "auto" && <Globe className="w-3.5 h-3.5" />}
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
}
