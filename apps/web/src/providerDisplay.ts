import type { ProviderRow } from "./types/klanker";

const PROVIDER_NAMES: Record<string, string> = {
  openrouter: "OpenRouter",
  "openrouter.local": "OpenRouter",
  openai: "OpenAI",
  "openai.default": "OpenAI",
  "openai.local": "OpenAI",
  anthropic: "Anthropic",
  "anthropic.local": "Anthropic",
  gemini: "Gemini",
  google: "Gemini",
  deepseek: "DeepSeek",
  mistral: "Mistral",
  groq: "Groq",
  xai: "xAI",
  lmstudio: "LM Studio",
  "lmstudio.local": "LM Studio",
  ollama: "Ollama",
  "ollama.local": "Ollama",
  echo: "Echo",
  "acp.devin": "Devin",
  "acp.claude": "Claude Code",
  "acp.codex": "Codex",
};

function stripProviderSlug(raw: string): string {
  return raw.trim().replace(/^acp\./i, "").replace(/\.(local|default)$/i, "");
}

/** Human provider label for settings cards, badges and picker rows. */
export function providerDisplayName(provider: string | Pick<ProviderRow, "name" | "label" | "kind">): string {
  const label = typeof provider === "object" ? provider.label?.trim() : "";
  if (label) return label;
  const raw = typeof provider === "string" ? provider.trim() : provider.name.trim();
  if (!raw) return "Provider";
  const direct = PROVIDER_NAMES[raw.toLowerCase()];
  if (direct) return direct;
  const stripped = stripProviderSlug(raw);
  return PROVIDER_NAMES[stripped.toLowerCase()] || stripped || raw;
}

/** Split OpenRouter-style vendor prefixes out of the primary model label.
 *  The raw id remains the caller's tooltip/filter key — this helper only
 *  shapes the visual projection. */
export function modelDisplayName(model: string, provider = ""): { primary: string; vendor?: string } {
  const raw = model.trim();
  if (!raw) return { primary: provider ? providerDisplayName(provider) : "Auto" };
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) {
    return { primary: raw.slice(slash + 1), vendor: raw.slice(0, slash) };
  }
  return { primary: raw };
}

/** Known model-family/vendor tokens with their correct brand casing —
 *  acronyms uppercase, the rest exactly as the vendor writes them. */
const MODEL_TOKEN_CASING: Record<string, string> = {
  claude: "Claude",
  gpt: "GPT",
  gemini: "Gemini",
  llama: "Llama",
  mistral: "Mistral",
  qwen: "Qwen",
  deepseek: "DeepSeek",
  kimi: "Kimi",
};

/** Pure digits/dots — one version-ish token inside an id (`5.5`, `4`, `20240801`). */
const VERSIONISH_TOKEN = /^[\d.]+$/;
/** A rejoined hyphen-run of version-ish tokens (`4-5`, `2-1`) or a plain one. */
const VERSIONISH_RUN = /^[\d][\d.\-]*$/;

/** Split a vendor-stripped id into display tokens. Hyphen-joined digit/dot
 *  runs stay joined so versions survive as written (`claude-sonnet-4-5`
 *  keeps `4-5`); every other separator (underscore/space/colon) breaks. */
function tokenizeModelId(id: string): string[] {
  const tokens: string[] = [];
  for (const chunk of id.split(/[_\s:]+/).filter(Boolean)) {
    const parts = chunk.split("-").filter(Boolean);
    let i = 0;
    while (i < parts.length) {
      if (VERSIONISH_TOKEN.test(parts[i])) {
        let run = parts[i];
        while (i + 1 < parts.length && VERSIONISH_TOKEN.test(parts[i + 1])) {
          run += `-${parts[i + 1]}`;
          i += 1;
        }
        tokens.push(run);
      } else {
        tokens.push(parts[i]);
      }
      i += 1;
    }
  }
  return tokens;
}

/** Human-readable fallback for model ids that carry no provider-supplied
 *  name (ACP agents, manual manifest entries): strip the vendor prefix,
 *  hyphen/slash-case → Title Case with known family casing applied, and
 *  version-ish digit/dot runs passed through unchanged. Display-only — the
 *  raw id stays the wire key, tooltip and search key. */
export function prettifyModelId(model: string): string {
  const raw = model.trim();
  if (!raw) return "";
  const slash = raw.lastIndexOf("/");
  const noVendor = slash >= 0 && slash < raw.length - 1 ? raw.slice(slash + 1) : raw;
  const tokens = tokenizeModelId(noVendor);
  if (!tokens.length) return raw;
  const pretty = tokens
    .map((tok) => {
      if (VERSIONISH_RUN.test(tok)) return tok;
      const mapped = MODEL_TOKEN_CASING[tok.toLowerCase()];
      if (mapped) return mapped;
      return tok.charAt(0).toUpperCase() + tok.slice(1);
    })
    .join(" ");
  return pretty || raw;
}

/** Picker display label for one wire model id: the provider-supplied
 *  discovery name verbatim when one exists, else the prettified-id
 *  fallback. Callers strip effort suffixes before resolving so variant
 *  badges stay out of the label (consistent with the family grouping). */
export function modelDisplayLabel(model: string, explicitName?: string): string {
  const name = (explicitName || "").trim();
  if (name) return name;
  return prettifyModelId(model) || model.trim();
}
