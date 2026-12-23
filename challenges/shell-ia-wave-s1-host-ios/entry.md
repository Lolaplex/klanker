---
name: shell-ia-wave-s1-host-ios
area: cli
needs: []
accept: "cd apps/web && pnpm exec tsc --noEmit && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/hostPicker.test.ts src/mobileUx.test.tsx"
surface: web
status: landed
evidence: M
provenance: klanker@202673f
---

# shell-ia-wave-s1-host-ios

Wave S1 of the Shell IA Grand Plan (`klanker@202673f`): fix the two immediate high-impact UX bugs and strip dead shell residue.

1. **Host Switcher eligibility vs display mismatch:** `hostPickerVisible` (`apps/web/src/hostPicker.ts:89-102`) excludes `via === "hub"`, while backend `_host_row_clean` (`src/klanker/mgmt.py:212-225`) defaults missing `via` to `"hub"` and hub-routed real members carry `via: "hub"`. Real online compute devices therefore collapse `onlineCompute` to `1` and hide the Host Switcher on both desktop and mobile while `☁N` counts raw rows. Separate transport provenance (`via`) from compute capability (`role`/`can_execute`), align `☁N` and `hostPickerVisible` on canonicalized compute hosts, and filter infrastructure-only hub rows out of selectable execution rows.
2. **iOS PWA blurry top edge:** Remove full-shell `transform: translateZ(0)` (`apps/web/src/App.tsx:2887-2896`) under `viewport-fit=cover`/`black-translucent` and use clean `100dvh` layout + solid safe-area top cap.
3. **Dead residue cleanup:** Remove dead `MissionControlPanel.tsx`, dead `PluginTabStrip` implementation, unused `ChatConsole.host` prop doc, unused `PrimaryRail.herderActive` prop, and the false `⌘M` Workshop shortcut advertisement.

## Acceptance

1. Real online member hosts transported `via: "hub"` count as eligible compute hosts; `HostPicker` renders reliably on Desktop and Mobile whenever ≥2 compute hosts exist or a repo is pinned.
2. Infrastructure-only `role: "hub"` rows never appear as selectable chat execution targets.
3. Root PWA shell drops `translateZ(0)` compositing hack without regressing keyboard viewport handling.
4. Dead code (`MissionControlPanel.tsx`, `PluginTabStrip`, false `⌘M`) removed with `tsc --noEmit` 0 errors and all web tests passing.

## Notes

- Part 1 of 3 in the Shell IA Grand Plan (`shell-ia-wave-s1-host-ios` → `shell-ia-wave-s2-attention-topbar` → `shell-ia-wave-s3-pinnable-nav`).
