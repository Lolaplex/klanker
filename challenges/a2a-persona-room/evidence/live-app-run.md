# a2a-persona-room — Live Server Verification

Verified against a real running `klanker serve --no-telegram` instance whose live `A2ADispatcher` background wake loop claimed and executed signed A2A messages between personas `ada` and `bob` via `make_loop_turn_executor` → `klanker.turn` → `runner.loop`.

## What Was Wired

- **Shared room session resolver (`src/klanker/a2a_room.py`):** Added `resolve_a2a_room_session(ws, persona_a, persona_b)` reusing `a2a_conversation_key` (`a2a:<A>:<B>`) and `_session_id_for_key` (preferring any existing `ses_*` bound to `a2a:<A>:<B>` in `SessionStore(ws)` regardless of which persona spoke first).
- **Live A2A dispatch wiring (`src/klanker/a2a_dispatch.py`):**
  - Updated `make_loop_turn_executor` so non-delegated persona-to-persona turns resolve `(conv_key, session_id)` via `resolve_a2a_room_session`, pass `conversation="a2a:<A>:<B>"`, `session=session_id`, `room_mode=True`, and `actor={"display_name": sender, "username": sender}` to `run_loop_turn`.
  - Added `_accepts_kwarg(fn, name)` handling `VAR_KEYWORD` (`**kwargs`) wrappers so `actor` and `turn_mode` are preserved even when `loop_governor_compat` wraps `run_loop_turn(*args, **kwargs)` at serve boot.
  - Preserved delegated specialist jobs (`delegation=True`) on their per-job `a2a-<conversation>` session pin.

## Live App Run Summary

1. Booted `klanker serve --no-telegram` with personas `ada` and `bob` in workspace `demo` and a local OpenAI-compatible SSE stub recording every LLM request's assembled prompt `messages`.
2. Sent 4 signed A2A messages (`ada -> bob`, `bob -> ada`, `ada -> bob`, `bob -> ada`) via HTTP `POST /v1/workspaces/demo/a2a/messages`, each starting a fresh root `conv-*` thread.
3. Verified via `GET /v1/workspaces/demo/a2a/threads` (HTTP 200), `SessionStore(ws)`, `TraceStore(ws.traces)`, `assemble_messages`, and `msgsync.project_traces`:
   - All turns in both directions resolved to **one** shared `ses_*` session bound to `conversation == "a2a:ada:bob"` (`session_count: 1`).
   - Every subsequent LLM prompt saw the prior turns from the other participant (`message_count: 2 -> 4 -> 6 -> 8 -> 10`; `seen_tokens` grew from `["A2A_TURN_1"]` to `["A2A_TURN_1", "A2A_TURN_2", "A2A_TURN_3"]`).
   - `assemble_messages` on the shared session returned all 10 assembled messages.
   - `msgsync.project_traces` projected `msg:user_name` carrying both `"ada"` and `"bob"`.

### Live Run Output Excerpt

```json
{
  "workspace": "demo",
  "conversation_key": "a2a:ada:bob",
  "session_count": 1,
  "shared_session_id": "ses_fdf5e77840452317b0815b2b",
  "messages_sent": [
    {"turn": 1, "from": "ada", "to": "bob", "conversation_id": "conv-4c73039fe66c4303acc9"},
    {"turn": 2, "from": "bob", "to": "ada", "conversation_id": "conv-9d0e3dbecdd5411581c9"},
    {"turn": 3, "from": "ada", "to": "bob", "conversation_id": "conv-eb2ea05340874aa88229"},
    {"turn": 4, "from": "bob", "to": "ada", "conversation_id": "conv-e40f73c19cd0447296d8"}
  ],
  "llm_recorded": [
    {"turn": 1, "seen_tokens": ["A2A_TURN_1"], "message_count": 2},
    {"turn": 2, "seen_tokens": ["A2A_TURN_1"], "message_count": 4},
    {"turn": 3, "seen_tokens": ["A2A_TURN_1", "A2A_TURN_2"], "message_count": 6},
    {"turn": 4, "seen_tokens": ["A2A_TURN_1", "A2A_TURN_2"], "message_count": 8},
    {"turn": 5, "seen_tokens": ["A2A_TURN_1", "A2A_TURN_2", "A2A_TURN_3"], "message_count": 10}
  ],
  "assembled_count": 10,
  "projected_msg_user_names": ["ada", "bob"]
}
```
