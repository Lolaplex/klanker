/** Conservative detector for TeX input. Currency-like single dollars are not
 *  enough on their own unless a closing delimiter exists; \( / \[ and $$
 *  blocks always count. */
export function containsMarkdownMath(text: string): boolean {
  if (!text) return false;
  if (text.includes("\\(") || text.includes("\\[")) return true;
  if (/\$\$[\s\S]+?\$\$/.test(text)) return true;
  return /(^|[^\w$])\$[^\s$][^$\n]*[^\s$]\$(?!\w)/.test(text);
}
