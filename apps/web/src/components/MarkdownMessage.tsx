import React, { Suspense } from "react";
import { cleanAgentEcho } from "../agentEcho";

const MarkdownRenderer = React.lazy(() => import("./MarkdownRenderer"));

function useStreamingMarkdownText(text: string, isStreaming: boolean): string {
  const [rendered, setRendered] = React.useState(text);
  const lastRenderRef = React.useRef(0);
  React.useEffect(() => {
    if (!isStreaming) {
      setRendered(text);
      return;
    }
    const elapsed = performance.now() - lastRenderRef.current;
    const delay = Math.max(0, 250 - elapsed);
    const timer = window.setTimeout(() => {
      lastRenderRef.current = performance.now();
      setRendered(text);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [text, isStreaming]);
  return isStreaming ? rendered : text;
}

export const MarkdownMessage = React.memo(function MarkdownMessage({ text, isStreaming = false }: { text: string; isStreaming?: boolean }) {
  const cleaned = cleanAgentEcho(text);
  const renderedText = useStreamingMarkdownText(cleaned, isStreaming);
  return (
    <div className="klanker-md select-text min-w-0 break-words font-sans text-[14px] leading-[1.65]">
      {/* Raw HTML is escaped by react-markdown. Do not add rehype-raw. */}
      <Suspense fallback={<div className="whitespace-pre-wrap">{cleaned}</div>}>
        <MarkdownRenderer text={renderedText} />
      </Suspense>
    </div>
  );
});
