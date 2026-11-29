; Tacit installer hooks. The runtime (bun.exe and the hub) lives under $INSTDIR\runtime and is
; started by Tacit.exe, so Tacit.exe has to go first or it would restart the hub we just stopped.
; Only processes whose file is under $INSTDIR are touched; the data folder is never removed here.
;
; The installer is a 32-bit process, so the PowerShell it starts is 32-bit too and cannot read the
; path of a 64-bit process (Get-Process .Path is empty); WMI's ExecutablePath works from either.

!macro TacitStopProcesses
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = '$INSTDIR'; foreach ($$n in 'Tacit.exe','bun.exe','Tacit.exe','bun.exe') { Get-CimInstance Win32_Process | Where-Object { $$_.Name -eq $$n -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue } }; Start-Sleep -Milliseconds 800"`
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro TacitStopProcesses
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro TacitStopProcesses
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Login autostart: Tacit writes the current user's Run entry; versions up to 0.1.x could also
  ; write the machine-wide one. Remove both (HKLM silently fails without admin rights).
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Tacit"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "Tacit"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "Tacit"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "Tacit"
  ; The runtime is generated content (bun cache, compiled files); remove whatever the file list missed.
  RMDir /r "$INSTDIR\runtime"
  RMDir "$INSTDIR"
!macroend
