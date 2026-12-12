; Klanker NSIS installer hooks.
;
; The app's `serve` child runs the vendored interpreter at
; `$INSTDIR\resources\runtime\python\python.exe` and keeps its DLLs
; (e.g. `DLLs\select.pyd`) mapped for its whole lifetime — it survives
; `Klanker.exe` exiting. The stock template's `CheckIfAppIsRunning` only
; registers the main binary with the Restart Manager, so upgrades and
; silent self-updates failed mid-copy with `Can't write: …\DLLs\*.pyd`.
;
; Order matters: the main exe supervises owned children and respawns a
; dead serve, so Klanker.exe must die first (same macro as the stock
; template → identical prompt-or-autokill UX; the template's own check
; right after this hook then no-ops). The runtime child is then killed
; silently — a serve child is an implementation detail of the app the
; user already agreed to close, so a second prompt would only add an
; abort point. Terminated by executable-path suffix (Restart Manager's
; graceful path waits ~30s on console children and still reports
; "could not be shut down"); a system-python serve never matches the
; `resources\runtime\python\python.exe` suffix. A missed kill is
; non-fatal here: the file copy still reports `Can't write` like
; stock if a lock survives.

!macro KlankerKillRunningProcesses
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  ${If} ${FileExists} "$INSTDIR\resources\runtime\python\python.exe"
    ; -EncodedCommand: quoting a pipeline through nsExec is fragile. The
    ; installer is 32-bit, so $SYSDIR powershell is too — Get-Process .Path
    ; silently fails on the 64-bit child, hence the Win32_Process CIM query
    ; (its provider resolves ExecutablePath for any bitness) + Stop-Process
    ; -Id. Matches every process whose exe ends in
    ; resources\runtime\python\python.exe — the bundled serve child; a
    ; system python never matches that suffix.
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -EncodedCommand RwBlAHQALQBDAGkAbQBJAG4AcwB0AGEAbgBjAGUAIABXAGkAbgAzADIAXwBQAHIAbwBjAGUAcwBzACAALQBGAGkAbAB0AGUAcgAgACIATgBhAG0AZQA9ACcAcAB5AHQAaABvAG4ALgBlAHgAZQAnACIAIAB8ACAAVwBoAGUAcgBlAC0ATwBiAGoAZQBjAHQAIAB7ACAAJABfAC4ARQB4AGUAYwB1AHQAYQBiAGwAZQBQAGEAdABoACAALQBsAGkAawBlACAAIgAqAFwAcgBlAHMAbwB1AHIAYwBlAHMAXAByAHUAbgB0AGkAbQBlAFwAcAB5AHQAaABvAG4AXABwAHkAdABoAG8AbgAuAGUAeABlACIAIAB9ACAAfAAgAEYAbwByAEUAYQBjAGgALQBPAGIAagBlAGMAdAAgAHsAIABTAHQAbwBwAC0AUAByAG8AYwBlAHMAcwAgAC0ASQBkACAAJABfAC4AUAByAG8AYwBlAHMAcwBJAGQAIAAtAEYAbwByAGMAZQAgAC0ARQByAHIAbwByAEEAYwB0AGkAbwBuACAAUwBpAGwAZQBuAHQAbAB5AEMAbwBuAHQAaQBuAHUAZQAgAH0A'
    Pop $R0
    ; File /r never deletes: a stale site-packages layer (older wheels,
    ; user pip installs) survives under the new payload and wins imports.
    ; The bundled runtime is owned by the app — wipe it so the payload's
    ; site-packages is exactly what runs. Files are unlocked by now.
    RMDir /r "$INSTDIR\resources\runtime\python\Lib\site-packages"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro KlankerKillRunningProcesses
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro KlankerKillRunningProcesses
!macroend
