---
type: concept
id: frag-install-time-child-sweeps-must-survive-wow64
provenance: NSIS upgrade-debug walk 2026-12-12 — sweep verified alive-but-ineffective from the installer's own bitness
ts: 2026-12-12
---

Belief: a kill sweep run by an installer must enumerate processes through
an API that survives the installer's own bitness — on Windows the NSIS
installer is 32-bit, so its `$SYSDIR` powershell is too, and
`Get-Process .Path` silently yields nothing on 64-bit targets.

The bundled-runtime `python.exe` serve child outlives `Klanker.exe` and
locks its `DLLs\*.pyd`, breaking NSIS overwrites. The first sweeps looked
correct and killed the child when run from a 64-bit shell — then did
nothing inside the installer, because the 32-bit WOW64 PowerShell cannot
open the main-module handle on 64-bit processes; the `Where-Object`
filter quietly matched zero. Two parallel traps compounded the debug:
`-Command "..."` quoting through makensis→nsExec collapses inner quotes
(solved by base64 `-EncodedCommand`), and `Restart Manager`'s graceful
shutdown stalls ~30s on console children before reporting failure.

The working sweep keys on `Win32_Process` via CIM — the WMI provider
resolves `ExecutablePath` for any bitness — and kills by
`Stop-Process -Id`, which needs no module handle. Corollary: verify
install-time cleanup from the same bitness the installer will use, not
from the shell you happen to be in.
