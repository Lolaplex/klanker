import { teamLineFrom } from "./chatSync";
import type { ChatMessage } from "./types/klanker";

type PatchMessages = (fn: (rows: ChatMessage[]) => ChatMessage[]) => void;

/** Live team-stream cursor: one assistant bubble per speaker, split at the
 *  first tagged delta of the next speaker. */
export function createTeamSpeakerSplitter(
  firstId: string,
  lead: string,
  patch: PatchMessages,
  newId: () => string,
) {
  let id = firstId;
  let speaker = lead;
  let length = 0;
  const extra: string[] = [];
  const mark = (nextSpeaker: string) => {
    const target = id;
    patch((rows) => rows.map((row) => row.id === target ? { ...row, persona: nextSpeaker } : row));
  };
  return {
    id: () => id,
    wrote: (n: number) => { length += n; },
    accept: (nextSpeaker: string, flush: () => void, text = ""): string => {
      const wire = text.trim();
      if (wire.startsWith("[team] ")) {
        flush();
        const line = teamLineFrom(wire);
        if (!line) return "";
        const after = id;
        const row: ChatMessage = {
          id: newId(),
          role: "klanker",
          content: "",
          timestamp: new Date().toISOString(),
          teamLine: line,
        };
        patch((rows) => {
          const index = rows.findIndex((m) => m.id === after);
          const out = [...rows];
          out.splice(index < 0 ? out.length : index + 1, 0, row);
          return out;
        });
        return "";
      }
      if (!nextSpeaker || nextSpeaker === speaker) return id;
      flush();
      speaker = nextSpeaker;
      if (!length) {
        mark(nextSpeaker);
        return id;
      }
      const after = id;
      const row: ChatMessage = {
        id: newId(),
        role: "klanker",
        content: "",
        timestamp: new Date().toISOString(),
        persona: nextSpeaker,
      };
      patch((rows) => {
        const index = rows.findIndex((m) => m.id === after);
        const out = [...rows];
        out.splice(index < 0 ? out.length : index + 1, 0, row);
        return out;
      });
      id = row.id;
      length = 0;
      extra.push(id);
      return id;
    },
    reset: (): Set<string> => {
      const out = new Set(extra);
      extra.length = 0;
      id = firstId;
      speaker = lead;
      length = 0;
      return out;
    },
  };
}
