# Evidence

- `grep -rn "audio/speech\|audio/transcriptions" src` finds no client in klanker or agents-relay; the requests live in agents-voice and agents-ears.
- klanker tests: 1930 passed, 2 skipped. `tests/test_phase6_capabilities_and_hooks.py::test_the_setup_choice_reaches_every_voice_caller`.
- agents-relay: `tests/test_voice.py` (engines present, failing, missing).
- Open: real speech on a real host.
