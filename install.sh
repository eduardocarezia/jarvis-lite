#!/usr/bin/env bash
# Copyright (c) 2026 Eduardo Carezia / Automatiza AI
# SPDX-License-Identifier: MIT
#
# Instalador 1-linha do Jarvis para macOS (sem quarentena do navegador / zero Gatekeeper).
# Uso:
#   curl -fsSL https://raw.githubusercontent.com/eduardocarezia/jarvis-lite/main/install.sh | bash

set -euo pipefail

REPO="${JARVIS_REPO:-eduardocarezia/jarvis-lite}"
TAG="${JARVIS_VERSION:-latest}"
APP_NAME="Jarvis.app"
DEST_DIR="${JARVIS_APP_DIR:-/Applications}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Este script é para macOS. No Windows use:"
  echo "  irm https://raw.githubusercontent.com/eduardocarezia/jarvis-lite/main/install.ps1 | iex"
  exit 1
fi

ARCH="$(uname -m)"
if [[ "$ARCH" != "arm64" ]]; then
  echo "Aviso: o build oficial atual é Apple Silicon (arm64). Seu Mac reportou: $ARCH."
fi

if [[ ! -w "$DEST_DIR" ]]; then
  DEST_DIR="$HOME/Applications"
  mkdir -p "$DEST_DIR"
fi

echo "==> Consultando release ($TAG) em github.com/$REPO..."
if [[ "$TAG" == "latest" ]]; then
  API_URL="https://api.github.com/repos/$REPO/releases/latest"
else
  API_URL="https://api.github.com/repos/$REPO/releases/tags/$TAG"
fi

DMG_URL="$(curl -fsSL -H "User-Agent: Jarvis-Installer" "$API_URL" | grep -oE 'https://[^"]+Jarvis-[^"]+-arm64\.dmg' | head -n 1 || true)"
if [[ -z "$DMG_URL" ]]; then
  echo "Erro: não foi possível localizar o arquivo .dmg na release $TAG."
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/jarvis-install.XXXXXX")"
MOUNT_DIR="$TMP_DIR/mnt"
DMG_FILE="$TMP_DIR/Jarvis.dmg"
mkdir -p "$MOUNT_DIR"

cleanup() {
  hdiutil detach "$MOUNT_DIR" -quiet 2>/dev/null || true
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

echo "==> Baixando $DMG_URL..."
curl -fL --progress-bar "$DMG_URL" -o "$DMG_FILE"

echo "==> Montando imagem e instalando em $DEST_DIR/$APP_NAME..."
hdiutil attach "$DMG_FILE" -nobrowse -quiet -mountpoint "$MOUNT_DIR"
if [[ ! -d "$MOUNT_DIR/$APP_NAME" ]]; then
  echo "Erro: $APP_NAME não encontrado dentro do DMG."
  exit 1
fi

# Encerra instância anterior caso esteja rodando
pkill -x jarvis 2>/dev/null || pkill -x Jarvis 2>/dev/null || true
sleep 0.4

rm -rf "$DEST_DIR/$APP_NAME"
ditto "$MOUNT_DIR/$APP_NAME" "$DEST_DIR/$APP_NAME"
xattr -dr com.apple.quarantine "$DEST_DIR/$APP_NAME" 2>/dev/null || true

echo "==> Jarvis instalado em $DEST_DIR/$APP_NAME! Abrindo..."
open "$DEST_DIR/$APP_NAME"
