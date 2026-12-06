import React, { Suspense } from "react";

const MarkdownRenderer = React.lazy(() => import("./MarkdownRenderer"));

export const MarkdownMessage = React.memo(function MarkdownMessage({ text }: { text: string }) {
  return (
    <div className="klanker-md select-text min-w-0 break-words font-sans text-[14px] leading-[1.65]">
      {/* Raw HTML is escaped by react-markdown. Do not add rehype-raw. */}
      <Suspense fallback={<div className="whitespace-pre-wrap">{text}</div>}>
        <MarkdownRenderer text={text} />
      </Suspense>
    </div>
  );
});
