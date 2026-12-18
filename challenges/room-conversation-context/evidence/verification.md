# Verification — 2026-12-19

Tree: agents-relay `85256c8`; agents-harness `a0c1f79`; klanker `70e29b7`.

Oracle: two messages from different users in one provider-scoped room land in one shared session, while a DM from the second user does not join that room session.

Measured:
- agents-relay `python -m pytest -q tests/test_chat_rooms.py` (run together with agents-harness `tests/test_chat_room_loop.py`) -> 96 passed in 25.80s.
- Direct harness room replay probe (standalone probe script run from `agents-harness`) -> PASS with output: `session=ses_01MA5DBWMGZ473KNGS0M9FESA8`, `session_is_ses=true`, `prior_ada_present=true`, `prior_ada_labeled=true`, `current_bob_labeled=true`, `ambient_protocol_present=true`.
- `python -m pytest -q tests/test_msgsync.py -k test_room_actor_projects_user_name_and_conversation` -> 1 passed, 17 deselected in 0.91s; pins projection of `msg:user_name` and `session:conversation`.

Implementation evidence:
- agents-harness `tests/test_chat_room_loop.py::test_two_room_members_share_one_session_but_keep_distinct_users` starts a room turn for user 111, runs a second room turn for user 222, asserts the same session id, asserts both distinct users/actors are preserved, then asserts a DM from user 222 receives a different session.
- `test_room_assembly_suppresses_private_profile_and_labels_current_speaker` pins the shared-room privacy contract and per-user speaker labeling.
- agents-relay `tests/test_chat_rooms.py` pins provider-scoped `ConversationRef` keys, escaping, Discord/Telegram collision isolation, room argv/env propagation, and independent thread/parent preferences.
- `build_loop_argv` / `prepare_loop` propagate `--conversation`, `--room-mode`, actor JSON, platform message id, `AGENTS_CONVERSATION`, `AGENTS_CHAT_TARGET`, and `AGENTS_ROOM_MODE` into the loop process.

Landing commit: klanker `2661fe0` (durable room sessions) plus the relay/harness room-contract lineage now present at the measured heads.
