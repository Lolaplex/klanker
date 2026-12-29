# macos-keychain-read-cache verification (2026-12-29)

- Added negative-read caching (`Option<String>`) to `apps/desktop/src-tauri/src/secrets.rs` so missing keys do not re-hit the OS keyring on repeated `get()` calls.
- Verified single-hit caching and `set()`/`delete()` invalidation deterministically via `test_keyring_read_count`:
  - `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --lib secrets::tests` -> `14 passed; 0 failed`.
