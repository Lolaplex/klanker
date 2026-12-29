---
name: one-search
area: brain
needs: []
accept: on real data of one person at least 10 of 12 natural questions (half of them not in the language of the file) have the right file among the first five, in under 100 ms, over memory, past chats and workspace files
surface: any
status: landed
evidence: M
provenance: maintainer request 2026-12-28 + measurement 2026-12-29
---

# one-search

Klanker should find what it needs, no matter if it is in a memory file, a
past chat or a document. Since
2026-12-29 `agents_memory.find` does, see `evidence/2026-12-29-real-data.md`.

## Measured before

12 questions in German, asked the way a person asks, against the memory of
one person and one workspace (about 1,900 parts):

| | right file in the first 5 | in the first 20 | time |
| --- | --- | --- | --- |
| `search_memory` then | 1 | 2 | seconds |
| one common SQLite index (words and trigrams), the question alone | 4 | 7 | 6 ms |
| the same, plus two or three search terms in the words of the files | 11 | 12 | 21 ms |

The search terms in the last row were written by hand by somebody who knew
the files, so the real number with a model will be lower. Building the index
took one second.

## Direction

- The files stay the truth, the index can be thrown away at any time.
- One index per person and one per workspace. A shared workspace never opens
  the one of a person.
- The agent passes its question and a few search terms, also in English. That
  replaces the optional vector lane: the model already knows the synonyms.
- Only changed files are read again.
- One tool instead of `search_memory`, `omnisearch`, tree and adapters.
- `agents-memory` keeps writing, and gives up its lanes, stores and fusion.

## Notes

Past research (`docs/research/memory-retrieval-direction.md`) measured with
made-up notes. Measure with real files first, and drop the idea if a model's
own search terms do not reach the acceptance.
