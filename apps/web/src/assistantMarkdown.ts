import React from "react";
import type { Components, Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypePrismPlus from "rehype-prism-plus/common";
import { safeUrl, visibleImageSrc } from "./chatUi.ts";

const LEAKED_TS_TAG = /^\s*<ts>\d{4}-\d{2}-\d{2}T[^<\s]+<\/ts>[ \t]*\r?/;

export function stripLeakedTimestampTags(text: string): string {
  const lines = text.split("\n");
  let inFence = false;
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (!inFence && LEAKED_TS_TAG.test(line)) {
      const stripped = line.replace(LEAKED_TS_TAG, "");
      if (stripped.trim() === "") continue;
      out.push(stripped);
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

export function normalizeAssistantMarkdown(text: string): string {
  return stripLeakedTimestampTags(text);
}

let cachedOptions: Pick<Options, "remarkPlugins" | "rehypePlugins" | "urlTransform"> | null = null;

export function assistantMarkdownOptions(): Pick<Options, "remarkPlugins" | "rehypePlugins" | "urlTransform"> {
  // One allocation per app, not per render: the objects are static.
  cachedOptions ??= {
    remarkPlugins: [remarkGfm, remarkMath],
    // Order matters: KaTeX transforms math spans first, prism then
    // highlights what remains inside fenced code. No rehype-raw — raw
    // HTML stays escaped (see markdownSafety.test.ts).
    rehypePlugins: [rehypeKatex, [rehypePrismPlus, { ignoreMissing: true, showLineNumbers: false }]],
    urlTransform: (url) => safeUrl(url),
  };
  return cachedOptions;
}

let cachedComponents: Components | null = null;

export function assistantMarkdownComponents(): Components {
  cachedComponents ??= {
    a(props) {
      const url = safeUrl(typeof props.href === "string" ? props.href : "");
      if (!url) return React.createElement("span", null, props.children);
      return React.createElement(
        "a",
        { href: url, title: props.title, target: "_blank", rel: "noreferrer noopener" },
        props.children
      );
    },
    table(props) {
      return React.createElement(
        "div",
        { className: "my-2 max-w-full overflow-x-auto" },
        React.createElement("table", null, props.children)
      );
    },
    img(props) {
      const url = visibleImageSrc(typeof props.src === "string" ? props.src : "");
      if (!url) return React.createElement("span", null, props.alt || "image");
      return React.createElement("img", {
        src: url,
        alt: props.alt || "",
        title: props.title,
        className: "max-w-full",
      });
    },
  };
  return cachedComponents;
}
