---
name: relay-thread-test-under-load
area: relay
needs: []
accept: test_auto_thread_sessions passes in 20 full runs of the relay tests on a loaded machine
surface: relay
status: open
evidence: M
provenance: agents-relay@14fc8f6
---

# relay-thread-test-under-load

`test_discord_top_level_prompt_creates_thread_and_dispatches_inside_it` in
agents-relay failed once in a full local run (1376 of 1377) while other test
suites ran at the same time: its list of dispatched prompts was empty. Alone it passed
three times, and in CI. The cause is unmeasured; a wait that is too short is
an assumption.

## Acceptance

Find the cause, then repeat the full run under load. Waiting for the event
instead of a fixed time is fine; skipping the test is not.

## Notes

The fix belongs in agents-relay.
