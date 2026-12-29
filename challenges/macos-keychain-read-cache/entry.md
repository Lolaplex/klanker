---
name: macos-keychain-read-cache
area: serve
needs: []
accept: "cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --lib secrets::tests"
surface: daemon
status: open
evidence: M
provenance: klanker@05574c5
---

# macos-keychain-read-cache

On macOS `tauri dev` (`Darwin`), launching the unsigned desktop binary triggers ~10 consecutive Keychain password dialogs for the `agents-host` entry before the main UI settles. Measured on `klanker@05574c5`: `apps/desktop/src-tauri/src/serve.rs` calls `resolved_token()` (which invokes `crate::secrets::get(&crate::secrets::relay_account("local"))`) repeatedly across startup, `sync_vault_to_keyring()`, `serve_status`, `serve_ensure_local`, `serve_restart`, and `persist_token()` with no process-local read cache. On Windows Credential Manager reads are silent; on macOS, each uncached `keyring::Entry::get_password()` call from an unsigned dev binary raises a modal Keychain prompt (and ad-hoc rebuilds invalidate "Always Allow").

## Acceptance

1. `apps/desktop/src-tauri/src/secrets.rs` maintains a process-scoped in-memory read cache invalidated on `set`/`delete`, so a single process launch performs at most one OS keyring read per account key.
2. `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --lib secrets::tests` includes a deterministic test proving repeated `get()` calls for the same key hit the backend once, and `set()`/`delete()` invalidate the cache entry.
3. Manual macOS check: launching unsigned `target/debug/Klanker` triggers at most one Keychain prompt (not ~10) during cold start + initial settings load.

## Notes

- Long-term release fix: sign macOS `.app` bundles with a stable Apple Developer ID and Designated Requirement so Keychain ACLs survive updates without re-prompting.
- Dev builds also benefit from the in-memory cache immediately, regardless of code signing.
- Keep `secrets.rs` cross-platform (Windows/macOS/Linux); never bypass or downgrade keyring storage to plaintext.

Reopened 2026-12-29: Only unit tests ran; Acceptance #3 (manual macOS cold-start check on unsigned `target/debug/Klanker` showing <=1 Keychain prompt) was never demonstrated or recorded.
