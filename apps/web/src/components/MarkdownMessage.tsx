import React, { Suspense } from "react";
import { cleanAgentEcho } from "../agentEcho";

const MarkdownRenderer = React.lazy(() => import("./MarkdownRenderer"));

export const MarkdownMessage = React.memo(function MarkdownMessage({ text }: { text: string }) {
  const cleaned = cleanAgentEcho(text);
  return (
    <div className="klanker-md select-text min-w-0 break-words font-sans text-[14px] leading-[1.65]">
      {/* Raw HTML is escaped by react-markdown. Do not add rehype-raw. */}
      <Suspense fallback={<div className="whitespace-pre-wrap">{cleaned}</div>}>
        <MarkdownRenderer text={cleaned} />
      </Suspense>
    </div>
  );
});
