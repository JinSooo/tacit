# Fetches the sherpa-onnx v2.0.1 Windows x64 shared libraries (same release as the Mac and Android builds)
# into windows\vendor\sherpa-onnx. Nothing is stored in git: the archive and each DLL are checked against the
# sha256 values below, and files already in place and matching are left alone.
#
#   powershell -ExecutionPolicy Bypass -File windows\scripts\fetch-sherpa.ps1
#
# The C API declarations in src-tauri\src\audio\vad.rs follow sherpa-onnx/c-api/c-api.h of this release
# (sha256 5698f38ba09ad2bdf085c56a6cbbd7741acf15e25f4ce5c7097b9702cadf437), as scripts/fetch-audio-lib.sh pins for the Mac.
$ErrorActionPreference = 'Stop'

$Release = 'sherpa-onnx-v2.0.1-win-x64-shared-MD-Release-no-tts-lib'
$Url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.1/$Release.tar.bz2"
$ArchiveSha = '3aea6fc2360ac67b349f61b5cbe237f34b2bb53dc805aa4b3df7ab23ba7ab35c'
$Dlls = [ordered]@{
  'sherpa-onnx-c-api.dll'            = '71728fb12b3a15a9ab7c4961fceafc6dd802f7fc038f461f5ea59e07d7104bec'
  'onnxruntime.dll'                  = '422d776ab0e3218260f7f628fcb84606aaa5c21116f720c8619a6da5e0b2e0f9'
  'onnxruntime_providers_shared.dll' = '0190137dee4933261c065c5d030c3568a68c7aa43cad942b4726a07011738bc2'
}

function Test-Sha([string]$Path, [string]$Expected) {
  (Test-Path -LiteralPath $Path -PathType Leaf) -and ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ieq $Expected)
}

$Vendor = Join-Path (Split-Path -Parent $PSScriptRoot) 'vendor\sherpa-onnx'
$Complete = $true
foreach ($name in $Dlls.Keys) { if (-not (Test-Sha (Join-Path $Vendor $name) $Dlls[$name])) { $Complete = $false } }
if ($Complete) { Write-Host "sherpa-onnx v2.0.1 already in $Vendor"; exit 0 }

$Staging = Join-Path ([System.IO.Path]::GetTempPath()) ("tacit-sherpa-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Staging | Out-Null
try {
  $Archive = Join-Path $Staging 'sherpa.tar.bz2'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -Uri $Url -OutFile $Archive -UseBasicParsing
  if (-not (Test-Sha $Archive $ArchiveSha)) { throw 'sherpa-onnx archive sha256 mismatch' }
  # bsdtar ships with Windows 10 1803+ and reads bzip2.
  & "$env:SystemRoot\System32\tar.exe" -xjf $Archive -C $Staging
  if ($LASTEXITCODE -ne 0) { throw 'tar failed to extract the archive' }
  foreach ($name in $Dlls.Keys) {
    if (-not (Test-Sha (Join-Path $Staging "$Release\lib\$name") $Dlls[$name])) { throw "$name sha256 mismatch" }
  }
  New-Item -ItemType Directory -Force -Path $Vendor | Out-Null
  foreach ($name in $Dlls.Keys) { Copy-Item -LiteralPath (Join-Path $Staging "$Release\lib\$name") -Destination (Join-Path $Vendor $name) -Force }
  Write-Host "sherpa-onnx v2.0.1 installed in $Vendor"
} finally {
  Remove-Item -LiteralPath $Staging -Recurse -Force -ErrorAction SilentlyContinue
}
