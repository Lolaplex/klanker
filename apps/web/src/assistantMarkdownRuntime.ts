import React from "react";
import type { Components, Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypePrismPlus from "rehype-prism-plus/common";
import { safeUrl, visibleImageSrc } from "./chatUi.ts";

let cachedOptions: Pick<Options, "remarkPlugins" | "rehypePlugins" | "urlTransform"> | null = null;
let cachedPlainOptions: Pick<Options, "remarkPlugins" | "rehypePlugins" | "urlTransform"> | null = null;

/** Runtime markdown pipeline. KaTeX deliberately stays out of this module:
 *  math plugins are dynamically imported by MarkdownRenderer only after a
 *  message exposes math delimiters. */
export function assistantMarkdownRuntimeOptions(highlightCode = true): Pick<Options, "remarkPlugins" | "rehypePlugins" | "urlTransform"> {
  if (!highlightCode) {
    cachedPlainOptions ??= {
      remarkPlugins: [remarkGfm],
      rehypePlugins: [],
      urlTransform: (url) => safeUrl(url),
    };
    return cachedPlainOptions;
  }
  cachedOptions ??= {
    remarkPlugins: [remarkGfm],
    rehypePlugins: [[rehypePrismPlus, { ignoreMissing: true, showLineNumbers: false }]],
    urlTransform: (url) => safeUrl(url),
  };
  return cachedOptions;
}

let cachedComponents: Components | null = null;

export function assistantMarkdownRuntimeComponents(): Components {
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
