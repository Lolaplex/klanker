import { t } from "./i18n";

const TEAM_LIMIT = /^The team has exchanged (\d+) messages\. Shall it go on\?$/;

/** Questions the app itself asks arrive in English; agents write their own. */
export function serverText(text: string): string {
  const limit = TEAM_LIMIT.exec(text.trim());
  if (limit) return t("The team has exchanged {n} messages. Shall it go on?", { n: limit[1] });
  // The two answers to it, as the person sent them.
  return text === "Go on" || text === "Enough" ? t(text) : text;
}

/** Label of an answer button; the answer itself is sent unchanged. */
export function optionLabel(option: string, question = ""): string {
  return TEAM_LIMIT.test(question.trim()) ? t(option) : option;
}
