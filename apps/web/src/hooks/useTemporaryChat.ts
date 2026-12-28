import { useEffect, useRef } from "react";

import { mapChat, type ChatBucket, type DeskChat } from "../chatBuckets";
import { t as tr } from "../i18n";
import { api } from "../services/api";
import type { KlankerInstance } from "../types/klanker";

interface Left {
  inst: KlankerInstance;
  ws: string;
  persona: string;
  key: string;
  chatId: string;
  session: string;
}

/** Deletes a temporary chat as soon as the person leaves it or the page. */
export function useTemporaryChat(args: {
  inst: KlankerInstance | null | undefined;
  ws: string;
  persona: string;
  selKey: string;
  openChat: DeskChat | null;
  setChats: React.Dispatch<React.SetStateAction<Record<string, ChatBucket>>>;
  onProblem: (text: string) => void;
}): { setTemporary: (on: boolean) => void } {
  const { inst, ws, persona, selKey, openChat, setChats, onProblem } = args;
  const open = useRef<Left | null>(null);
  const problem = useRef(onProblem);
  problem.current = onProblem;

  useEffect(() => {
    if (!inst || !openChat) return; // still loading, nobody left anything
    const left = open.current;
    open.current = openChat.temporary && openChat.session
      ? { inst, ws, persona, key: selKey, chatId: openChat.id, session: openChat.session }
      : null;
    if (!left || left.session === openChat.session) return;
    setChats((prev) => {
      const bucket = prev[left.key];
      if (!bucket) return prev;
      return { ...prev, [left.key]: { ...bucket, items: bucket.items.filter((i) => i.id !== left.chatId) } };
    });
    api.deleteSession(left.inst, left.ws, left.persona, left.session).catch(() => {
      problem.current(tr("The temporary chat could not be deleted right now. The server deletes it after 24 hours."));
    });
  }, [inst, ws, persona, selKey, openChat, setChats]);

  useEffect(() => {
    const onHide = (event: PageTransitionEvent) => {
      const left = open.current;
      // A page the browser keeps comes back as it was, so nobody left.
      if (!left || event.persisted) return;
      void api.deleteSession(left.inst, left.ws, left.persona, left.session, true).catch(() => {});
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, []);

  return {
    setTemporary: (on) => {
      if (openChat && !openChat.session) {
        setChats((prev) => mapChat(prev, selKey, openChat.id, (item) => ({ ...item, temporary: on })));
      }
    },
  };
}
