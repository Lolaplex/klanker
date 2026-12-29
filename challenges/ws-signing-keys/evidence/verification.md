# ws-signing-keys verification (2026-12-29)

- Added `agents_wire.control` (`ws-control-ed25519/1`, merged in `agents-wire#15`) and wired Ed25519 control-frame signing into all 5 `ws:announce`/`ws:revoke` publish sites and fail-closed spoke/hub verification in `src/klanker/wssync.py`.
- Added hub-forge falsifier `test_ws_announce_hub_forged_sender_rejected` in `tests/test_wssync.py`: unsigned or wrong-key-signed `ws:announce` claiming an owner device is rejected under `KLANKER_REQUIRE_SIGNED_WS_CONTROL=1` with member set unchanged.
- `pytest tests/test_wssync.py -k ws_announce` + neighbor hub announce/revoke tests: 12/12 passed.
