---
type: belief
id: frag-consentstore-holds-need-liveness
provenance: agents-ears watcher e2e 2026-12-12 (this box — real Discord holds + 3 phantom entries measured)
ts: 2026-12-12T00:00:00Z
tags: [ears, detection, windows]
---

Mic-hold detection reads `HKCU\Software\Microsoft\Windows\CurrentVersion\
CapabilityAccessManager\ConsentStore\microphone`, not the
`DeviceAccess\Global\{GUID}` hive — that path is an empty legacy stub on
modern builds, and a watcher pointed at it is silently blind (every poll
returns `[]`, no error). Win32 apps nest one level deeper under
`NonPackaged`, keyed by full exe path (`C:#dir#bin#app.exe`); allowlists
match the leaf basename.

`LastUsedTimeStop == 0` does not mean "currently holding" — it means
"never recorded a stop". Crashed or killed processes leave the entry 0
forever, so a phantom meeting would fire `meeting.detected` on every
watcher start and never end. `meeting_holders` therefore liveness-checks
NonPackaged image paths against a real process scan and drops dead
entries; a dead process can never be a meeting.

Two more measured truths: consent entries materialize only when audio
frames actually flow (stream open alone registers nothing), and the
recorded image is the real process binary — a renamed venv shim registers
under its base interpreter's path, so allowlist leaf-matching cannot be
spoofed by renaming an exe.
