import React, { useEffect, useMemo, useState } from "react";
import Markdown from "react-markdown";
import type { Options } from "react-markdown";
import { assistantMarkdownRuntimeComponents, assistantMarkdownRuntimeOptions } from "../assistantMarkdownRuntime";
import { normalizeAssistantMarkdown } from "../assistantMarkdown";
import { containsMarkdownMath } from "../markdownMath";
import { codeFenceText } from "../chatUi";
import { CopyButton } from "./CopyButton";
import type { OpenUiAction } from "./OpenUiBlock";

// openui blocks load only when an openui fence is actually rendered — zero
// bytes in this chunk otherwise (klanker#165).
const OpenUiBlock = React.lazy(() => import("./OpenUiBlock"));

/** Action events cross the markdown boundary as a window CustomEvent; the
 *  chat surface owns the actual session/workspace round-trip. Formatting
 *  happens here in the lazy chunk so the entry listener stays minimal. */
export function dispatchOpenUiAction(action: OpenUiAction) {
  const text = `[openui ${action.action || "run"}] ${JSON.stringify(action.payload ?? {})}`;
  window.dispatchEvent(new CustomEvent<string>("klanker:openui-action", { detail: text }));
}

function nodeText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (React.isValidElement(node)) {
    const props = node.props as { children?: React.ReactNode };
    return nodeText(props.children);
  }
  return "";
}

function fenceLanguage(node: React.ReactNode): string {
  if (Array.isArray(node)) {
    for (const child of node) {
      const lang = fenceLanguage(child);
      if (lang) return lang;
    }
    return "";
  }
  if (!React.isValidElement(node)) return "";
  const className = (node.props as { className?: string }).className || "";
  return /language-([\w+-]+)/.exec(className)?.[1] ?? "";
}

function CodeFence({ children }: { children?: React.ReactNode }) {
  const text = codeFenceText(nodeText(children));
  const lang = fenceLanguage(children);
  if (lang === "openui") {
    return (
      <React.Suspense fallback={<div className="my-1 h-8 animate-pulse rounded-md border border-strong bg-main" />}>
        <OpenUiBlock text={text} onAction={dispatchOpenUiAction} />
      </React.Suspense>
    );
  }
  return (
    <div className="my-2 overflow-hidden rounded-md border border-strong bg-main font-mono">
      <div className="flex items-center justify-between gap-2 border-b border-strong pl-3">
        <span className="truncate text-[10px] uppercase tracking-wider text-ink-muted">{lang || "code"}</span>
        <CopyButton text={text} label="Copy code" borderless className="mr-1" />
      </div>
      <pre className="select-text overflow-x-auto p-3 font-mono text-[12px] leading-relaxed">{children}</pre>
    </div>
  );
}

type MathPlugins = {
  remarkPlugins: NonNullable<Options["remarkPlugins"]>;
  rehypePlugins: NonNullable<Options["rehypePlugins"]>;
};

let mathPromise: Promise<MathPlugins> | null = null;

/** Load KaTeX exactly once, and only after math was observed in content. */
export function loadMarkdownMath(): Promise<MathPlugins> {
  mathPromise ??= Promise.all([
    import("remark-math"),
    import("rehype-katex"),
    import("katex/dist/katex.min.css"),
  ]).then(([remarkMath, rehypeKatex]) => ({
    remarkPlugins: [remarkMath.default],
    rehypePlugins: [rehypeKatex.default],
  }));
  return mathPromise;
}

export default function MarkdownRenderer({ text }: { text: string }) {
  const cleanText = useMemo(() => normalizeAssistantMarkdown(text), [text]);
  const needsMath = useMemo(() => containsMarkdownMath(cleanText), [cleanText]);
  const [math, setMath] = useState<MathPlugins | null>(null);

  useEffect(() => {
    if (!needsMath) return;
    let dead = false;
    void loadMarkdownMath().then((plugins) => {
      if (!dead) setMath(plugins);
    });
    return () => { dead = true; };
  }, [needsMath]);

  const hasCodeFence = useMemo(() => cleanText.includes("```"), [cleanText]);
  const props: Options = useMemo(() => {
    const base = assistantMarkdownRuntimeOptions(hasCodeFence);
    return {
      ...base,
      remarkPlugins: [...(base.remarkPlugins || []), ...((needsMath && math?.remarkPlugins) || [])],
      rehypePlugins: [...((needsMath && math?.rehypePlugins) || []), ...(base.rehypePlugins || [])],
      components: {
        ...assistantMarkdownRuntimeComponents(),
        pre: CodeFence,
      },
    };
  }, [math, needsMath, hasCodeFence]);

  if (needsMath && !math) {
    return <div className="whitespace-pre-wrap">{cleanText}</div>;
  }
  return <Markdown {...props}>{cleanText}</Markdown>;
}
