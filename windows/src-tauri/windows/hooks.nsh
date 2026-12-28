; Tacit installer hooks. Ask the application to finish saving before replacing files.
; The installer is 32-bit, so use WMI to check paths of 64-bit processes too.
; Keep paths out of the command string (an install directory can contain quotes).
AllowSkipFiles off

; Modern UI sizes the sidebar in dialog units, so translated fonts can stretch
; a round logo. Keep the width, center-crop the 164 x 400 art vertically.
; Only intercept the two sidebar controls. NSIS scales these in the same step as before.
!ifdef NSD_SetStretchedBitmap
  !macro TacitSidebarSize CONTROL
    System::Store "S"
    System::Call 'USER32::GetClientRect(p${CONTROL}, @r0)'
    System::Call '*$0(i,i,i.r0,i.r1)'
    System::Call 'KERNEL32::MulDiv(ir0,i400,i164)i.r2'
    IntOp $1 $1 - $2
    IntOp $1 $1 / 2
    System::Call 'USER32::SetWindowPos(p${CONTROL},p0,i0,ir1,ir0,ir2,i0x14)'
    System::Store "L"
  !macroend
  !macro TacitWizardBitmap CONTROL IMAGE HANDLE
    !if "${CONTROL}" == "$mui.WelcomePage.Image"
      !insertmacro TacitSidebarSize "${CONTROL}"
    !else if "${CONTROL}" == "$mui.FinishPage.Image"
      !insertmacro TacitSidebarSize "${CONTROL}"
    !endif
    ${NSD_SetStretchedBitmap} "${CONTROL}" "${IMAGE}" "${HANDLE}"
  !macroend
  !define /redef NSD_SetStretchedImage "!insertmacro TacitWizardBitmap "
!endif

!macro TacitStopProcesses
  ReadRegStr $1 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ReadRegStr $2 SHCTX "${UNINSTKEY}" "InstallLocation"
  ${If} $1 != ""
  ${AndIf} $2 == '"$INSTDIR"'
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
  ${AndIf} ${FileExists} "$INSTDIR\runtime\bun.exe"
  ${AndIfNot} ${FileExists} "$TacitSlot\prior\*.*"
    nsis_tauri_utils::SemverCompare "0.5.0" $1
    Pop $2
    ${If} $2 < 1
      Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --quit'
    ${EndIf}
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariable(t "TACIT_INSTALL_DIR", t "$INSTDIR")'
  ; A slow recording flush must not turn into a forced quit. Only the bundled
  ; runtime can still be held open independently by an AI tool.
  nsExec::Exec /TIMEOUT=45000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$ErrorActionPreference='Stop'; $$d = $$env:TACIT_INSTALL_DIR.TrimEnd('\'); function Own($$n,$$rel) { Get-CimInstance Win32_Process -Filter ('Name='+[char]39+$$n+[char]39) | Where-Object { $$_.ExecutablePath -eq ($$d+'\'+$$rel) } }; $$until=(Get-Date).AddSeconds(30); while (Own '${MAINBINARYNAME}.exe' '${MAINBINARYNAME}.exe') { if ((Get-Date) -ge $$until) { exit 2 }; Start-Sleep -Milliseconds 350 }; Own 'bun.exe' 'runtime\bun.exe' | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
  Pop $0
  ${If} $0 != 0
    !insertmacro TacitRefuse "请先在托盘菜单退出 Tacit，等录音保存后再试。" "Quit Tacit from the tray and wait for recordings to finish saving, then try again."
  ${EndIf}
!macroend

!macro TacitRefuse CHINESE ENGLISH
  ${IfNot} ${Silent}
    ${If} $LANGUAGE == 2052
      MessageBox MB_OK|MB_ICONEXCLAMATION "${CHINESE}"
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "${ENGLISH}"
    ${EndIf}
  ${EndIf}
  SetErrorLevel 1
  Quit
!macroend

; A rename within the install directory keeps one complete copy even on a full disk.
; Stage the old runtime (or an empty marker) first and restore it last.
; Renaming "prior" to "retired" commits the replacement.
Var TacitStaged
; Tauri includes hooks before defining PRODUCTNAME and MAINBINARYNAME.
; These functions run after TacitAcquireSlot has resolved both at the call site.
Var TacitSlot
Var TacitMainExe

!macro TacitFiles OP
  !insertmacro ${OP} "$TacitMainExe"
  !insertmacro ${OP} "uninstall.exe"
  !insertmacro ${OP} "bin\tacit.exe"
  !insertmacro ${OP} "onnxruntime.dll"
  !insertmacro ${OP} "onnxruntime_providers_shared.dll"
  !insertmacro ${OP} "sherpa-onnx-c-api.dll"
  !insertmacro ${OP} "tacit_qwen.dll"
  !insertmacro ${OP} "tacit_whisper.dll"
  !insertmacro ${OP} "tacit_whisper_avx2.dll"
!macroend

!macro TacitRejectConflict REL
  IfFileExists "$INSTDIR\${REL}" tacitForeignTarget
!macroend

!macro TacitSaveFile REL
  ${If} ${FileExists} "$INSTDIR\${REL}"
    Rename "$INSTDIR\${REL}" "$TacitSlot\prior\${REL}"
    IfErrors tacitFileBusy
  ${EndIf}
!macroend

!macro TacitRestoreFile REL
  ${If} ${FileExists} "$TacitSlot\prior\${REL}"
    ; MOVEFILE_REPLACE_EXISTING. A locked destination leaves our source intact.
    System::Call 'kernel32::MoveFileExW(w "$TacitSlot\prior\${REL}", w "$INSTDIR\${REL}", i 1)i.r0'
    StrCmp $0 0 tacitRestoreFailed
  ${EndIf}
!macroend

!macro TacitRemoveNewFile REL
  ${IfNot} ${FileExists} "$TacitSlot\prior\${REL}"
    Delete "$INSTDIR\${REL}"
    IfFileExists "$INSTDIR\${REL}" tacitRestoreFailed
  ${EndIf}
!macroend

; Never delete runtime.old-* by name. An old installer might have stopped there,
; and even a directory with a numeric suffix need not belong to Tacit.
Function TacitCleanSlot
  RMDir /r "$TacitSlot\retired"
  RMDir /r "$TacitSlot\partial"
  Delete "$TacitSlot\prior\ready"
  Delete "$TacitSlot\prior\empty"
  RMDir "$TacitSlot\prior\bin"
  RMDir "$TacitSlot\prior"
  IfFileExists "$TacitSlot\retired\*.*" tacitBusy
  IfFileExists "$TacitSlot\partial\*.*" tacitBusy
  IfFileExists "$TacitSlot\prior\*.*" tacitBusy
  Delete "$TacitSlot\installer-v1"
  RMDir "$TacitSlot"
  IfFileExists "$TacitSlot\*.*" tacitBusy
  ClearErrors
  Return
  tacitBusy:
    SetErrors
FunctionEnd

Function TacitRestore
  StrCpy $TacitStaged ""
  IfFileExists "$TacitSlot\installer-v1" 0 tacitRestoreFailed
  IfFileExists "$TacitSlot\prior\empty" tacitRestoreFiles
  IfFileExists "$TacitSlot\prior\runtime\*.*" 0 tacitRestoreFinished
  tacitRestoreFiles:
  ; Only a completed save pass proves that a missing backup means a NEW file.
  ; Retire that proof before restoring the first old file. A second interruption
  ; during recovery must never remove files that have already been put back.
  ${If} ${FileExists} "$TacitSlot\prior\ready"
    !insertmacro TacitFiles TacitRemoveNewFile
    ClearErrors
    Delete "$TacitSlot\prior\ready"
    IfErrors tacitRestoreFailed
  ${EndIf}
  ${If} ${FileExists} "$TacitSlot\prior\bin\tacit.exe"
    CreateDirectory "$INSTDIR\bin"
  ${EndIf}
  !insertmacro TacitFiles TacitRestoreFile
  ClearErrors
  ${If} ${FileExists} "$INSTDIR\runtime\*.*"
    Rename "$INSTDIR\runtime" "$TacitSlot\partial"
    IfErrors tacitRestoreFailed
  ${EndIf}
  IfFileExists "$TacitSlot\prior\empty" tacitRestoreFinished
  Rename "$TacitSlot\prior\runtime" "$INSTDIR\runtime"
  IfErrors tacitRestoreFailed
  tacitRestoreFinished:
    Call TacitCleanSlot
    Return
  tacitRestoreFailed:
    SetErrors
FunctionEnd

Function .onInstFailed
  ${If} $TacitStaged == "1"
    Call TacitRestore
  ${EndIf}
FunctionEnd

!macro TacitFinishInstall
  ${If} $TacitStaged == "1"
    ClearErrors
    Rename "$TacitSlot\prior" "$TacitSlot\retired"
    ${If} ${Errors}
      Abort
    ${EndIf}
    StrCpy $TacitStaged ""
    ; A locked file here can wait until the next installer run.
    Call TacitCleanSlot
    ClearErrors
  ${EndIf}
!macroend

!macro TacitAcquireSlot
  StrCpy $TacitSlot "$INSTDIR\.${PRODUCTNAME}-update"
  StrCpy $TacitMainExe "${MAINBINARYNAME}.exe"
  ; Serialize installers and uninstallers for this product.
  System::Call 'kernel32::SetLastError(i 0)'
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\${PRODUCTNAME}.Install")p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    !insertmacro TacitRefuse "另一个安装程序正在运行，请稍后再试。" "Another installer is running. Try again shortly."
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro TacitAcquireSlot
  ; Do not touch the files in an unrecognized directory, even on a retry.
  ${If} ${FileExists} "$TacitSlot\*.*"
    IfFileExists "$TacitSlot\installer-v1" 0 tacitRecoveryNeeded
    !insertmacro TacitStopProcesses
    Call TacitRestore
    IfErrors tacitRecoveryNeeded
  ${EndIf}

  System::Call 'kernel32::GetDiskFreeSpaceExW(w "$INSTDIR", *l .r1, *l .r2, *l .r3) i .r0'
  ${If} $0 <> 0
    System::Int64Op $1 / 1048576
    Pop $1
    ${If} $1 < 500
      !insertmacro TacitRefuse "磁盘空间不够，请先腾出约 500 MB 再试。" "Free up about 500 MB of disk space and try again."
    ${EndIf}
  ${EndIf}

  ${If} ${FileExists} "$INSTDIR\runtime\*.*"
    ${IfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    ${OrIfNot} ${FileExists} "$INSTDIR\runtime\bun.exe"
      Goto tacitForeignTarget
    ${EndIf}
    !insertmacro TacitStopProcesses
  ${Else}
    ; Another program may already own uninstall.exe, a DLL or bin\tacit.exe.
    !insertmacro TacitFiles TacitRejectConflict
  ${EndIf}
  ; Stage new installs too. On an aborted first copy the runtime may not yet
  ; contain bun.exe, so it must be recognized by this slot on the next run.
  ClearErrors
  CreateDirectory "$TacitSlot"
  FileOpen $0 "$TacitSlot\installer-v1" w
  IfErrors tacitRecoveryNeeded
  FileClose $0
  CreateDirectory "$TacitSlot\prior\bin"
  IfErrors tacitFileBusy
  ${If} ${FileExists} "$INSTDIR\runtime\*.*"
    Rename "$INSTDIR\runtime" "$TacitSlot\prior\runtime"
    IfErrors tacitFileBusy
  ${Else}
    FileOpen $0 "$TacitSlot\prior\empty" w
    IfErrors tacitFileBusy
    FileClose $0
  ${EndIf}
  StrCpy $TacitStaged "1"
  !insertmacro TacitFiles TacitSaveFile
  FileOpen $0 "$TacitSlot\prior\ready" w
  IfErrors tacitFileBusy
  FileClose $0
  Goto tacitReady

  tacitForeignTarget:
    !insertmacro TacitRefuse "这个文件夹已包含其他文件，请选一个空文件夹或原来的 Tacit 安装目录。" "Choose an empty folder or your existing Tacit installation."
  tacitFileBusy:
    Call TacitRestore
    IfErrors tacitRecoveryNeeded
    !insertmacro TacitRefuse "文件正在使用，请退出 Tacit 和连接它的 AI 工具后再试。" "Close Tacit and any connected AI tools, then try again."
  tacitRecoveryNeeded:
    !insertmacro TacitRefuse "无法恢复上一次安装。请关闭 Tacit 和连接它的 AI 工具，保留原安装目录，再运行安装包。" "Could not restore the previous installation. Close Tacit and any connected AI tools, keep the install folder and run this installer again."
  tacitReady:
    ClearErrors
!macroend

!define TACIT_WECHAT_ZIP_PROGID "${PRODUCTNAME}.WeChatZip"
!define TACIT_ZIP_VERB "Software\Classes\SystemFileAssociations\.zip\shell\${PRODUCTNAME}.Import"

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro TacitFinishInstall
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
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro TacitAcquireSlot
  ${If} ${FileExists} "$TacitSlot\prior\*.*"
    !insertmacro TacitRefuse "安装未完成，请先重新运行安装包恢复文件，再卸载。" "Run the installer again to recover the interrupted installation before uninstalling."
  ${EndIf}
  !insertmacro TacitStopProcesses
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

!macro TacitRemoveStartup ROOT
  ReadRegStr $0 ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" --autostart'
  ${OrIf} $0 == '$INSTDIR\${MAINBINARYNAME}.exe --autostart'
    DeleteRegValue ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
    DeleteRegValue ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ReadRegStr $0 HKCU "Software\Classes\${TACIT_WECHAT_ZIP_PROGID}\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    DeleteRegValue HKCU "Software\Classes\.zip\OpenWithProgids" "${TACIT_WECHAT_ZIP_PROGID}"
    DeleteRegKey HKCU "Software\Classes\${TACIT_WECHAT_ZIP_PROGID}"
  ${EndIf}
  ReadRegStr $0 HKCU "${TACIT_ZIP_VERB}\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    DeleteRegKey HKCU "${TACIT_ZIP_VERB}"
  ${EndIf}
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
  !insertmacro TacitRemoveStartup HKCU
  !insertmacro TacitRemoveStartup HKLM
  ; The runtime is generated content (bun cache, compiled files); remove whatever the file list missed.
  RMDir /r "$INSTDIR\runtime"
  RMDir "$INSTDIR"
!macroend
