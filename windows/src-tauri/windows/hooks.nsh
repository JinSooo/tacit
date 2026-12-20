; Tacit installer hooks. The runtime (bun.exe and the hub) lives under $INSTDIR\runtime and is
; started by Tacit.exe, so Tacit.exe has to go first or it would restart the hub we just stopped.
; AI tools also start runtime\bun.exe for their connection to Tacit and may restart it at any time.
; Only processes whose file is under $INSTDIR are touched; the data folder is never removed here.
;
; The installer is a 32-bit process, so the PowerShell it starts is 32-bit too and cannot read the
; path of a 64-bit process (Get-Process .Path is empty); WMI's ExecutablePath works from either.

; Give Tacit $R8 seconds to finish on its own, then stop whatever still runs from this folder.
; The folder travels in the environment: a quote in a Windows user name must not end the command.
!macro TacitStopProcesses SECONDS
  System::Call 'kernel32::SetEnvironmentVariable(t "TACIT_INSTALL_DIR", t "$INSTDIR")'
  System::Call 'kernel32::SetEnvironmentVariable(t "TACIT_INSTALL_WAIT", t "${SECONDS}")'
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = $$env:TACIT_INSTALL_DIR.TrimEnd('\') + '\'; function Own($$n) { Get-CimInstance Win32_Process | Where-Object { $$_.Name -eq $$n -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) } }; $$until = (Get-Date).AddSeconds([int]$$env:TACIT_INSTALL_WAIT); while ((Get-Date) -lt $$until -and (Own 'Tacit.exe')) { Start-Sleep -Milliseconds 300 }; foreach ($$n in 'tacit.exe','bun.exe','tacit.exe','bun.exe') { Own $$n | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue } }; Start-Sleep -Milliseconds 400"`
  Pop $0
!macroend

; Old runtimes that were still in use when they were replaced. Anything that stays is retried next time.
!macro TacitRemoveOldRuntimes
  FindFirst $0 $1 "$INSTDIR\runtime.old-*"
  ${DoWhile} $1 != ""
    RMDir /r "$INSTDIR\$1"
    FindNext $0 $1
  ${Loop}
  FindClose $0
!macroend

; The previous version, kept aside until the new one is complete.
Var TacitPrevious

; A failed installation (disk full, file locked) puts the previous version back, so it keeps working.
Function .onInstFailed
  ${If} $TacitPrevious != ""
    ${If} ${FileExists} "$TacitPrevious\command.exe"
      Delete "$INSTDIR\bin\tacit.exe"
      Rename "$TacitPrevious\command.exe" "$INSTDIR\bin\tacit.exe"
    ${EndIf}
    CopyFiles /SILENT "$TacitPrevious\program\*.*" "$INSTDIR"
    RMDir /r "$TacitPrevious\program"
    RMDir /r "$INSTDIR\runtime"
    Rename "$TacitPrevious" "$INSTDIR\runtime"
  ${EndIf}
FunctionEnd

!macro TacitRefuse CHINESE ENGLISH
  ${IfNot} ${Silent}
    ${If} $LANGUAGE == 2052
      MessageBox MB_OK|MB_ICONEXCLAMATION "${CHINESE}"
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "${ENGLISH}"
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    Exec '"$INSTDIR\${MAINBINARYNAME}.exe"'
  ${EndIf}
  SetErrorLevel 1
  Quit
!macroend

; Move the old runtime aside instead of writing over it. That proves nothing runs from it, and files
; that a new version no longer ships cannot stay behind. Nothing has been replaced if this fails.
!macro NSIS_HOOK_PREINSTALL
  !insertmacro TacitRemoveOldRuntimes
  ; Both versions exist side by side for a moment. $1 = free bytes for this user.
  System::Call 'kernel32::GetDiskFreeSpaceExW(w "$INSTDIR", *l .r1, *l .r2, *l .r3) i .r0'
  ${If} $0 <> 0
    System::Int64Op $1 / 1048576
    Pop $1
    ${If} $1 < 500
      !insertmacro TacitRefuse "磁盘空间不够，这次没有安装。请先腾出约 500 MB 再试。已有的版本和记录都没有变。" "There is not enough disk space, so nothing was installed. Free up about 500 MB and try again. Your current version and records are unchanged."
    ${EndIf}
  ${EndIf}

  ; 0.5.0 and later close cleanly when asked, with the conversation being recorded saved first.
  StrCpy $R8 0
  ReadRegStr $1 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${If} $1 != ""
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    nsis_tauri_utils::SemverCompare "0.5.0" $1
    Pop $2
    ${If} $2 < 1
      Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --quit'
      StrCpy $R8 25
    ${EndIf}
  ${EndIf}

  StrCpy $R9 0
  ${Do}
    !insertmacro TacitStopProcesses $R8
    StrCpy $R8 0
    ${IfNot} ${FileExists} "$INSTDIR\runtime\*.*"
      ${ExitDo}
    ${EndIf}
    System::Call 'kernel32::GetTickCount()i.r1'
    ClearErrors
    Rename "$INSTDIR\runtime" "$INSTDIR\runtime.old-$1"
    ${IfNot} ${Errors}
      StrCpy $TacitPrevious "$INSTDIR\runtime.old-$1"
      ${If} ${FileExists} "$INSTDIR\bin\tacit.exe"
        ClearErrors
        Rename "$INSTDIR\bin\tacit.exe" "$TacitPrevious\command.exe"
        ${If} ${Errors}
          Rename "$TacitPrevious" "$INSTDIR\runtime"
          StrCpy $TacitPrevious ""
          !insertmacro TacitRefuse "Tacit 命令正在使用，请稍后再更新。" "The Tacit command is in use. Try updating again shortly."
        ${EndIf}
      ${EndIf}
      CreateDirectory "$TacitPrevious\program"
      CopyFiles /SILENT "$INSTDIR\*.exe" "$TacitPrevious\program"
      CopyFiles /SILENT "$INSTDIR\*.dll" "$TacitPrevious\program"
      ${ExitDo}
    ${EndIf}
    IntOp $R9 $R9 + 1
    ${If} $R9 >= 10
      !insertmacro TacitRefuse "有程序正在使用 Tacit 的后台组件，这次没有更新，原来的版本和记录都没有变。$\r$\n$\r$\n请先退出正在连接 Tacit 的 AI 工具（例如 Claude Code、Codex、Cursor），再更新一次。" "Another app is using Tacit's background component, so nothing was updated. Your current version and records are unchanged.$\r$\n$\r$\nQuit the AI tools that are connected to Tacit (for example Claude Code, Codex or Cursor), then update again."
    ${EndIf}
    Sleep 700
  ${Loop}
!macroend

!define TACIT_WECHAT_ZIP_PROGID "${PRODUCTNAME}.WeChatZip"
!define TACIT_ZIP_VERB "Software\Classes\SystemFileAssociations\.zip\shell\${PRODUCTNAME}.Import"

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\${PRODUCTNAME}\Command" "InstallDir" "$INSTDIR"
  ; Add an Open With choice without setting the .zip default, separately for each product name.
  WriteRegStr HKCU "Software\Classes\${TACIT_WECHAT_ZIP_PROGID}" "" "${PRODUCTNAME}"
  WriteRegStr HKCU "Software\Classes\${TACIT_WECHAT_ZIP_PROGID}\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\${TACIT_WECHAT_ZIP_PROGID}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\.zip\OpenWithProgids" "${TACIT_WECHAT_ZIP_PROGID}" ""
  ; The Mac imports a forwarded chat from the share menu; Windows gets a right-click entry on .zip files.
  ${If} $LANGUAGE == 2052
    WriteRegStr HKCU "${TACIT_ZIP_VERB}" "MUIVerb" "导入到 ${PRODUCTNAME}"
  ${Else}
    WriteRegStr HKCU "${TACIT_ZIP_VERB}" "MUIVerb" "Import to ${PRODUCTNAME}"
  ${EndIf}
  WriteRegStr HKCU "${TACIT_ZIP_VERB}" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "${TACIT_ZIP_VERB}\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  ; tacit:// links belong to the released app. A test build under another product name must not take them over.
  ${If} "${PRODUCTNAME}" == "Tacit"
    WriteRegStr HKCU "Software\Classes\tacit" "" "URL:Tacit"
    WriteRegStr HKCU "Software\Classes\tacit" "URL Protocol" ""
    WriteRegStr HKCU "Software\Classes\tacit\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
    WriteRegStr HKCU "Software\Classes\tacit\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "--agent-open=%1"'
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  StrCpy $TacitPrevious ""
  !insertmacro TacitRemoveOldRuntimes
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro TacitStopProcesses 0
  ReadRegStr $0 HKCU "Software\${PRODUCTNAME}\Command" "InstallDir"
  ${If} $0 == $INSTDIR
    nsExec::Exec '"$INSTDIR\runtime\bun.exe" --config=NUL --no-env-file "$INSTDIR\runtime\hub\src\command-link.ts" "${PRODUCTNAME}"'
    Pop $0
    DeleteRegValue HKCU "Software\${PRODUCTNAME}\Command" "InstallDir"
    ; Leave no empty keys behind. Anything another install of the same product still keeps there stays.
    DeleteRegKey /ifempty HKCU "Software\${PRODUCTNAME}\Command"
    DeleteRegKey /ifempty HKCU "Software\${PRODUCTNAME}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue HKCU "Software\Classes\.zip\OpenWithProgids" "${TACIT_WECHAT_ZIP_PROGID}"
  DeleteRegKey HKCU "Software\Classes\${TACIT_WECHAT_ZIP_PROGID}"
  DeleteRegKey HKCU "${TACIT_ZIP_VERB}"
  ReadRegStr $0 HKCU "Software\Classes\tacit\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "--agent-open=%1"'
    DeleteRegKey HKCU "Software\Classes\tacit"
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ; A per-user uninstall cannot remove a machine firewall rule without admin rights.
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Tacit" dir=in program="$INSTDIR\runtime\bun.exe"'
  Pop $0
  Pop $1
  ; Login autostart: Tacit writes the current user's Run entry; versions up to 0.1.x could also
  ; write the machine-wide one. Remove both (HKLM silently fails without admin rights).
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
  ; The runtime is generated content (bun cache, compiled files); remove whatever the file list missed.
  RMDir /r "$INSTDIR\runtime"
  !insertmacro TacitRemoveOldRuntimes
  RMDir "$INSTDIR"
!macroend
