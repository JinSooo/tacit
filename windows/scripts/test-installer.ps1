# Run with PowerShell 7 after a Tauri NSIS build.
# Compiles the actual pre-install/rollback hooks into an unregistered, silent
# fixture. It never invokes the real installer or registers any shell commands.
#Requires -Version 7
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$hooks = (Resolve-Path "$PSScriptRoot\..\src-tauri\windows\hooks.nsh").Path
foreach ($cache in @("$PSScriptRoot\..\src-tauri\target\.tauri", "$env:LOCALAPPDATA\tauri")) {
    if (!(Test-Path -LiteralPath $cache)) { continue }
    $compiler = Get-ChildItem "$cache\NSIS*\makensis.exe" -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    $plugin = Get-ChildItem "$cache\NSIS-plugins\*\Plugins\x86-unicode\nsis_tauri_utils.dll" -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($compiler -and $plugin) { break }
}
if (!$compiler -or !$plugin) { throw 'Build a Tauri NSIS installer first to download makensis and nsis_tauri_utils.' }

$id = [guid]::NewGuid().ToString('N')
$work = Join-Path ([IO.Path]::GetTempPath()) "tacit-setup-test-$id"
$inst = Join-Path $work "安装 ' & QA"
$slot = "$inst\.TacitFixture-update"
$old = [ordered]@{
    'Tacit.exe' = 'old app'
    'uninstall.exe' = 'old uninstaller'
    'bin\tacit.exe' = 'old command'
    'runtime\hub\entry' = 'old runtime'
    'runtime\bun.exe' = 'old runtime executable'
    'tacit_qwen.dll' = 'old library'
}
$unrelated = @{
    'runtime.old-notes\keep' = 'unrelated file'
    'runtime.old-111\keep' = 'another unrelated file'
    'other.dll' = 'other library'
}

function Write-FixtureFiles($files) {
    foreach ($rel in $files.Keys) {
        $file = Join-Path $inst $rel
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
        [IO.File]::WriteAllText($file, $files[$rel])
    }
}

function Assert-FixtureFiles($files) {
    foreach ($rel in $files.Keys) {
        if ([IO.File]::ReadAllText((Join-Path $inst $rel)) -cne $files[$rel]) { throw "Lost $rel" }
    }
}

function Assert-Rollback {
    Assert-FixtureFiles $old
    foreach ($rel in @('.TacitFixture-update', 'runtime\partial', 'tacit_whisper.dll')) {
        if (Test-Path -LiteralPath "$inst\$rel") { throw "Unexpected leftover $rel" }
    }
}

function Invoke-Fixture([string]$step, [int]$expected, [string]$locked) {
    $handle = if ($locked) { [IO.File]::OpenRead("$inst\$locked") }
    try {
        $proc = Start-Process "$work\probe-$step.exe" -ArgumentList '/S' -NoNewWindow -PassThru
        if (!$proc.WaitForExit(75000)) { $proc.Kill(); $proc.WaitForExit(); throw "Timed out in $step" }
        if ($proc.ExitCode -ne $expected) { throw "Expected exit $expected in $step, got $($proc.ExitCode)" }
    } finally {
        if ($handle) { $handle.Dispose() }
    }
    Assert-FixtureFiles $unrelated
}

$ns=@'
Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
ShowInstDetails nevershow
SetCompress off
Name "Tacit QA"
OutFile "__FILE__"
InstallDir "__TESTROOT__"
!addplugindir /x86-unicode "__PLUGIN__"
!include "LogicLib.nsh"
; Tauri includes the hooks before it defines the product and executable.
!include "__HOOKS__"
!define PRODUCTNAME "TacitFixture"
!define MAINBINARYNAME "Tacit"
!define UNINSTKEY "Software\TacitSyntheticFixtureInstall\__ID__"
Function .onInit
 StrCpy $INSTDIR "__TESTROOT__"
 IfFileExists "$INSTDIR\fixture.flag" +2 0
 Abort
FunctionEnd
Section
 SetOutPath "$INSTDIR"
 !insertmacro NSIS_HOOK_PREINSTALL
 CreateDirectory "$INSTDIR\bin"
 CreateDirectory "$INSTDIR\runtime"
 FileOpen $0 "$INSTDIR\runtime\partial" w
 FileWrite $0 "incomplete"
 FileClose $0
 FileOpen $0 "$INSTDIR\Tacit.exe" w
 FileWrite $0 "new program"
 FileClose $0
 FileOpen $0 "$INSTDIR\bin\tacit.exe" w
 FileWrite $0 "new command"
 FileClose $0
 FileOpen $0 "$INSTDIR\tacit_qwen.dll" w
 FileWrite $0 "new dll"
 FileClose $0
 FileOpen $0 "$INSTDIR\tacit_whisper.dll" w
 FileWrite $0 "new library"
 FileClose $0
 __EXIT__
 FileOpen $0 "$INSTDIR\runtime\bun.exe" w
 FileWrite $0 "new runtime executable"
 FileClose $0
 FileOpen $0 "$INSTDIR\uninstall.exe" w
 FileWrite $0 "new uninstaller"
 FileClose $0
 !insertmacro TacitFinishInstall
SectionEnd
'@

New-Item -Path $work -ItemType Directory | Out-Null
try {
    Write-FixtureFiles $unrelated
    Write-FixtureFiles @{'fixture.flag' = $id}
    $steps = @{ interrupt = "SetErrorLevel 57`n Quit"; fail = "Abort"; finish = "" }
    foreach ($step in $steps.Keys) {
        $source = "$work\probe-$step.nsi"
        $body = $ns.Replace('__FILE__', "$work\probe-$step.exe").Replace('__PLUGIN__', $plugin.DirectoryName).
            Replace('__TESTROOT__', $inst).Replace('__HOOKS__', $hooks).Replace('__ID__', $id).Replace('__EXIT__', $steps[$step])
        [IO.File]::WriteAllText($source, $body, [Text.UTF8Encoding]::new($true))
        & $compiler.FullName /V2 $source
        if ($LASTEXITCODE) { throw "Failed to compile $step" }
    }

    # A partial first install has neither an old runtime nor a complete bun.exe.
    Invoke-Fixture interrupt 57
    Invoke-Fixture fail 2
    if ((Test-Path -LiteralPath "$inst\runtime") -or (Test-Path -LiteralPath "$inst\Tacit.exe")) { throw 'Partial first copy remained' }

    # A folder with another application's uninstaller is not an empty target.
    Write-FixtureFiles @{'uninstall.exe' = 'other product'}
    Invoke-Fixture finish 1
    Assert-FixtureFiles @{'uninstall.exe' = 'other product'}
    Remove-Item -LiteralPath "$inst\uninstall.exe"

    Write-FixtureFiles $old
    Invoke-Fixture fail 2
    Assert-Rollback
    Invoke-Fixture finish 1 'bin\tacit.exe'
    Assert-Rollback

    # Stop restoring part-way through, after Tacit.exe has already been put back.
    Invoke-Fixture interrupt 57
    Invoke-Fixture finish 1 'bin\tacit.exe'
    Assert-FixtureFiles @{'Tacit.exe' = 'old app'; '.TacitFixture-update\prior\bin\tacit.exe' = 'old command'}
    Invoke-Fixture fail 2
    Assert-Rollback

    Invoke-Fixture finish 0
    Assert-FixtureFiles @{'Tacit.exe' = 'new program'; 'bin\tacit.exe' = 'new command'; 'runtime\bun.exe' = 'new runtime executable'}
    if ((Test-Path -LiteralPath $slot) -or (Test-Path -LiteralPath "$inst\runtime\hub\entry")) { throw 'Old runtime remained' }

    $foreign = @{'.TacitFixture-update\retired\keep' = 'not owned by the installer'}
    Write-FixtureFiles $foreign
    Invoke-Fixture finish 1
    Assert-FixtureFiles $foreign
    'Windows installer recovery passed (first copy, aborted upgrade, locked file, interrupted recovery, retry, success, unknown directory).'
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}
