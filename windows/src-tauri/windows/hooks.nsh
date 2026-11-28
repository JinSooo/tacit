; Tacit installer hooks. The runtime (bun.exe and the hub) lives under $INSTDIR\runtime and is
; started by Tacit.exe, so Tacit.exe has to go first or it would restart the hub we just stopped.
; Only processes whose file is under $INSTDIR are touched; the data folder is never removed here.

!macro TacitStopProcesses
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = '$INSTDIR'; foreach ($$n in 'Tacit','bun','Tacit','bun') { Get-Process -Name $$n -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 800"`
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro TacitStopProcesses
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro TacitStopProcesses
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; The runtime is generated content (bun cache, compiled files); remove whatever the file list missed.
  RMDir /r "$INSTDIR\runtime"
  RMDir "$INSTDIR"
!macroend
