# Copyright (c) 2026 Eduardo Carezia / Automatiza AI
# SPDX-License-Identifier: MIT
#
# Instalador 1-linha do Jarvis para Windows x64 (baixa direto da GitHub Release sem bloqueio do navegador).
# Uso (PowerShell):
#   irm https://raw.githubusercontent.com/eduardocarezia/jarvis-lite/main/install.ps1 | iex
# Modo portátil (.zip sem instalador):
#   $env:JARVIS_PORTABLE="1"; irm https://raw.githubusercontent.com/eduardocarezia/jarvis-lite/main/install.ps1 | iex

$ErrorActionPreference = "Stop"

$Repo = if ($env:JARVIS_REPO) { $env:JARVIS_REPO } else { "eduardocarezia/jarvis-lite" }
$Tag = if ($env:JARVIS_VERSION) { $env:JARVIS_VERSION } else { "latest" }
$UsePortable = ($env:JARVIS_PORTABLE -eq "1" -or $env:JARVIS_PORTABLE -eq "true")

$ApiUrl = if ($Tag -eq "latest") {
  "https://api.github.com/repos/$Repo/releases/latest"
} else {
  "https://api.github.com/repos/$Repo/releases/tags/$Tag"
}

Write-Host "==> Consultando release ($Tag) em github.com/$Repo..." -ForegroundColor Cyan
$Release = Invoke-RestMethod -Uri $ApiUrl -Headers @{ "User-Agent" = "Jarvis-Installer" }

$SetupAsset = $Release.assets | Where-Object { $_.name -like "Jarvis-*-x64-setup.exe" } | Select-Object -First 1
$PortableAsset = $Release.assets | Where-Object { $_.name -like "Jarvis-*-win64-portable.zip" } | Select-Object -First 1

if (-not $UsePortable -and $SetupAsset) {
  $OutFile = Join-Path $env:TEMP $SetupAsset.name
  Write-Host "==> Baixando $($SetupAsset.name)..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $SetupAsset.browser_download_url -OutFile $OutFile -UseBasicParsing
  Unblock-File -Path $OutFile -ErrorAction SilentlyContinue

  Write-Host "==> Iniciando instalador do Jarvis..." -ForegroundColor Green
  Start-Process -FilePath $OutFile
} elseif ($PortableAsset) {
  $OutZip = Join-Path $env:TEMP $PortableAsset.name
  $DestDir = if ($env:JARVIS_INSTALL_DIR) { $env:JARVIS_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Jarvis" }

  Write-Host "==> Baixando versão portátil $($PortableAsset.name)..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $PortableAsset.browser_download_url -OutFile $OutZip -UseBasicParsing
  Unblock-File -Path $OutZip -ErrorAction SilentlyContinue

  Get-Process -Name "Jarvis" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 400

  if (Test-Path $DestDir) {
    Remove-Item -Path $DestDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path $DestDir -Force | Out-Null
  Expand-Archive -Path $OutZip -DestinationPath $DestDir -Force
  Get-ChildItem -Path $DestDir -Recurse -File | Unblock-File -ErrorAction SilentlyContinue

  $ExePath = Join-Path $DestDir "Jarvis.exe"
  if (-not (Test-Path $ExePath)) {
    throw "Jarvis.exe não encontrado após extrair $($PortableAsset.name)."
  }

  Write-Host "==> Jarvis instalado em $DestDir! Abrindo..." -ForegroundColor Green
  Start-Process -FilePath $ExePath
} else {
  throw "Nenhum instalador (Jarvis-*-x64-setup.exe ou Jarvis-*-win64-portable.zip) encontrado na release $Tag."
}
