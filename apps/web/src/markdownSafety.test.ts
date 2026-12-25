import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { assistantMarkdownComponents, assistantMarkdownOptions, normalizeAssistantMarkdown } from "./assistantMarkdown.ts";

function render(markdown: string): string {
  return renderToStaticMarkup(
    React.createElement(Markdown, {
      ...assistantMarkdownOptions(),
      components: assistantMarkdownComponents(),
      children: normalizeAssistantMarkdown(markdown),
    })
  );
}

describe("assistant markdown", () => {
  it("renders emphasis and keeps raw HTML as text", () => {
    const html = render("Hello **world**\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>");
    assert.match(html, /<strong>world<\/strong>/);
    assert.equal(/<script\b/i.test(html), false);
    assert.equal(/<img\b/i.test(html), false);
    assert.match(html, /&lt;script&gt;/);
  });

  it("does not emit javascript links", () => {
    const html = render("[x](javascript:alert(1)) and [y](https://example.com/a)");
    assert.equal(/javascript:/i.test(html), false);
    assert.match(html, /href="https:\/\/example.com\/a"/);
  });

  it("does not load an image from a script URL", () => {
    const html = render("![pic](javascript:alert(1))");
    assert.equal(/<img\b/i.test(html), false);
    assert.equal(/javascript:/i.test(html), false);
  });
});

describe("markdown math + code highlighting pipeline", () => {
  it("renders inline math through rehype-katex", () => {
    const html = render("energy is $E = mc^2$ end");
    assert.ok(html.includes("katex"), `katex class missing: ${html.slice(0, 200)}`);
  });

  it("renders display math without executing script payloads inside it", () => {
    const html = render("$$x^2$$\n\n<script>alert(1)</script>");
    assert.ok(html.includes("katex"), "katex missing for display math");
    assert.equal(/<script\b/i.test(html), false);
  });

  it("highlights fenced code with prism tokens", () => {
    const html = render("```js\nconst x = 1\n```");
    assert.ok(html.includes("language-js") || html.includes("token"), `prism classes missing: ${html.slice(0, 300)}`);
  });
});

describe("mermaid fence safety", () => {
  it("renders click payloads as inert text in a normal code block", () => {
    const html = render("```mermaid\ngraph TD\n  click A call alert(1)\n```");
    assert.ok(html.includes("language-mermaid") || html.includes("mermaid"), "mermaid code fence class missing");
    assert.ok(html.includes("click A call alert(1)"), "mermaid source must remain visible as plain text");
    assert.equal(/<script\b/i.test(html), false);
    assert.equal(/onclick/i.test(html), false);
    assert.equal(/<svg\b/i.test(html), false);
  });

  it("escapes html-like labels instead of injecting them", () => {
    const html = render("```mermaid\ngraph TD\n  A[\"<script>alert(1)</script>\"]\n```");
    assert.equal(/<script\b/i.test(html), false);
    assert.match(html, /&lt;script&gt;/);
    assert.equal(/<svg\b/i.test(html), false);
  });
});

describe("leaked timestamp tags", () => {
  it("strips a <ts> tag prefix on the same line", () => {
    const html = render("<ts>2026-12-25T16:15:22.000000Z</ts> Hi. Die Werkzeuge sind bereit.");
    assert.equal(/<ts>/i.test(html), false);
    assert.ok(html.includes("Hi. Die Werkzeuge sind bereit."), `text missing: ${html}`);
  });

  it("strips a <ts> tag on its own line", () => {
    const html = render("<ts>2026-12-25T16:15:22.000000Z</ts>\nHello");
    assert.equal(/<ts>/i.test(html), false);
    assert.ok(html.includes("Hello"), `text missing: ${html}`);
  });

  it("keeps <ts> tags inside fenced code blocks intact", () => {
    const html = render("```\n<ts>2026-12-25T16:15:22.000000Z</ts>\n```");
    assert.ok(html.includes("&lt;ts&gt;") || html.includes("<ts>"), `tag stripped inside fence: ${html}`);
  });
});
