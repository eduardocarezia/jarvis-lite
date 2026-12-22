# Copyright (c) 2026 Eduardo Carezia / Automatiza AI
# SPDX-License-Identifier: MIT
#
# Builds a 100% self-contained Windows x64 installer (NSIS .exe) + portable .zip for Jarvis.
# Includes: Tauri v2 Jarvis.exe + desktop-service Rust helper + Go WhatsApp service + Node runtime + Chrome Extension + Panel.

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptDir "..")
$DesktopDir = Join-Path $RepoRoot "apps\desktop"
$TauriDir = Join-Path $DesktopDir "src-tauri"
$RuntimeStage = Join-Path $TauriDir "resources\runtime"
$OutDir = Join-Path $RepoRoot "dist-release"

$Pkg = Get-Content (Join-Path $RepoRoot "package.json") -Raw | ConvertFrom-Json
$Version = if ($Pkg.version) { $Pkg.version } else { "1.2.1" }

Write-Host "[package-windows] Building Jarvis v$Version (win32-x64)..."

# 1. Build TS packages, Chrome extension, static Go WhatsApp binary (.exe), Rust Windows desktop helper, and standalone bundle
Write-Host "[package-windows] [1/4] Running pnpm build..."
Push-Location $RepoRoot
try {
  pnpm build
  if ($LASTEXITCODE -ne 0) { throw "pnpm build failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}

# 2. Stage self-contained runtime
Write-Host "[package-windows] [2/4] Staging self-contained Windows runtime into $RuntimeStage..."
if (Test-Path $RuntimeStage) { Remove-Item $RuntimeStage -Recurse -Force }
New-Item -ItemType Directory -Path $RuntimeStage -Force | Out-Null

Copy-Item (Join-Path $RepoRoot "packages\server\dist-bundle\server.mjs") (Join-Path $RuntimeStage "server.mjs")
Copy-Item (Join-Path $RepoRoot "packages\server\dist-bundle\mcp-stdio.mjs") (Join-Path $RuntimeStage "mcp-stdio.mjs")
Copy-Item (Join-Path $RepoRoot "services\whatsapp-service\bin\jarvis-lite-whatsapp.exe") (Join-Path $RuntimeStage "jarvis-lite-whatsapp.exe")
Copy-Item (Join-Path $RepoRoot "services\desktop-service\windows\target\release\jarvis-desktop-windows.exe") (Join-Path $RuntimeStage "jarvis-desktop-windows.exe")
$SttExe = Join-Path $RepoRoot "services\stt-service\target\release\jarvis-stt.exe"
if (Test-Path $SttExe) {
  Copy-Item $SttExe (Join-Path $RuntimeStage "jarvis-stt.exe")
  foreach ($dllDir in @(
    (Join-Path $RepoRoot "services\stt-service\target\release"),
    (Join-Path $RepoRoot "services\stt-service\target\release\build")
  )) {
    if (Test-Path $dllDir) {
      Get-ChildItem -Path $dllDir -Filter "*.dll" -ErrorAction SilentlyContinue | ForEach-Object {
        Copy-Item $_.FullName (Join-Path $RuntimeStage $_.Name) -Force
      }
    }
  }
}
Copy-Item (Join-Path $RepoRoot "apps\panel") (Join-Path $RuntimeStage "panel") -Recurse
Copy-Item (Join-Path $RepoRoot "packages\extension\dist") (Join-Path $RuntimeStage "chrome-extension") -Recurse

$NodeExe = if ($env:JARVIS_NODE_BIN -and (Test-Path $env:JARVIS_NODE_BIN)) {
  $env:JARVIS_NODE_BIN
} elseif ($env:JARVIS_LITE_NODE_BIN -and (Test-Path $env:JARVIS_LITE_NODE_BIN)) {
  $env:JARVIS_LITE_NODE_BIN
} else {
  (Get-Command node).Source
}
Copy-Item $NodeExe (Join-Path $RuntimeStage "jarvis-node.exe")

# Smoke-test bundled runtime & desktop helper cleanly
$BundledVer = & (Join-Path $RuntimeStage "jarvis-node.exe") (Join-Path $RuntimeStage "server.mjs") --version
if ($LASTEXITCODE -ne 0) { throw "Bundled server verification failed" }
$DesktopVer = & (Join-Path $RuntimeStage "jarvis-desktop-windows.exe") --version
if ($LASTEXITCODE -ne 0) { throw "Desktop helper verification failed" }
Write-Host "[package-windows]   Verified bundled server:  $BundledVer"
Write-Host "[package-windows]   Verified desktop helper:  $DesktopVer"

# 3. Build Tauri v2 NSIS Windows installer with embedded runtime resources
Write-Host "[package-windows] [3/4] Building Tauri v2 NSIS installer..."
Push-Location $DesktopDir
try {
  $hasCargoTauri = $false
  try {
    & cargo tauri --version *> $null
    if ($LASTEXITCODE -eq 0) { $hasCargoTauri = $true }
  } catch {
    $hasCargoTauri = $false
  }

  if ($hasCargoTauri) {
    cargo tauri build --config src-tauri/tauri.windows.conf.json --bundles nsis
  } else {
    pnpm dlx @tauri-apps/cli@2 build --config src-tauri/tauri.windows.conf.json --bundles nsis
  }
  if ($LASTEXITCODE -ne 0) { throw "Tauri Windows NSIS build failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}

# 4. Collect NSIS installer + build portable Windows .zip + Windows zero-terminal kit
Write-Host "[package-windows] [4/4] Collecting release artifacts in $OutDir..."
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null

$NsisDir = Join-Path $TauriDir "target\release\bundle\nsis"
$SetupExe = Get-ChildItem -Path $NsisDir -Filter "*-setup.exe" | Select-Object -First 1
if (-not $SetupExe) {
  throw "NSIS setup executable not found in $NsisDir"
}
$FinalSetup = Join-Path $OutDir "Jarvis-$Version-x64-setup.exe"
Copy-Item $SetupExe.FullName $FinalSetup -Force

# Also build portable Windows folder .zip (double-click Jarvis.exe, zero install)
$PortableStage = Join-Path $env:TEMP "jarvis-portable-$Version"
if (Test-Path $PortableStage) { Remove-Item $PortableStage -Recurse -Force }
New-Item -ItemType Directory -Path $PortableStage -Force | Out-Null
Copy-Item (Join-Path $TauriDir "target\release\jarvis.exe") (Join-Path $PortableStage "Jarvis.exe")
Copy-Item $RuntimeStage (Join-Path $PortableStage "runtime") -Recurse

$PortableZip = Join-Path $OutDir "Jarvis-$Version-win64-portable.zip"
if (Test-Path $PortableZip) { Remove-Item $PortableZip -Force }
Compress-Archive -Path "$PortableStage\*" -DestinationPath $PortableZip -Force
Remove-Item $PortableStage -Recurse -Force

# Package Windows zero-terminal kit .zip too
Push-Location $RepoRoot
try {
  node scripts/package-kit-zip.mjs --target=windows
  if ($LASTEXITCODE -ne 0) { throw "package-kit-zip failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}

Get-ChildItem $OutDir | Format-Table Name, Length
Write-Host "[package-windows] PASS: $FinalSetup & $PortableZip prontos!"
