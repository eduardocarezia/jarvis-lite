#!/usr/bin/env bash
# Copyright (c) 2026 Eduardo Carezia / Automatiza AI
# SPDX-License-Identifier: MIT
#
# Builds a 100% self-contained macOS Jarvis Lite.app + dist-release/Jarvis-Lite-<ver>-arm64.dmg.
# Zero Node.js and zero Go required on the user's machine!

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DESKTOP_DIR="${REPO_ROOT}/apps/desktop"
TAURI_DIR="${DESKTOP_DIR}/src-tauri"

export PATH="${HOME}/.cargo/bin:${PATH}:/opt/homebrew/bin:/usr/local/bin"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[package-macos-dmg] ERROR: macOS packaging requires Darwin." >&2
  exit 1
fi

for cmd in node pnpm go cargo hdiutil codesign shasum ditto; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "[package-macos-dmg] ERROR: Required tool '${cmd}' not found in PATH." >&2
    exit 1
  fi
done

VERSION="$(node -e "const fs=require('fs'); console.log(JSON.parse(fs.readFileSync(process.argv[1],'utf8')).version || '1.0.0');" "${REPO_ROOT}/package.json")"
ARCH="$(uname -m)"
DMG_ARCH="${ARCH}"
if [[ "${ARCH}" == "arm64" || "${ARCH}" == "aarch64" ]]; then
  DMG_ARCH="arm64"
fi

echo "[package-macos-dmg] Building Jarvis Lite v${VERSION} (${DMG_ARCH})..."

# 1. Build TS packages, Chrome extension, static Go WhatsApp binary, and standalone server bundle
echo "[package-macos-dmg] [1/5] Building workspace + WhatsApp binary + standalone bundle..."
(cd "${REPO_ROOT}" && pnpm build)

# 2. Build lightweight Tauri v2 Jarvis Lite.app
echo "[package-macos-dmg] [2/5] Building Tauri v2 Jarvis Lite.app..."
if command -v cargo-tauri >/dev/null 2>&1 || cargo tauri --version >/dev/null 2>&1; then
  (cd "${DESKTOP_DIR}" && cargo tauri build --bundles app)
else
  (cd "${DESKTOP_DIR}" && pnpm dlx @tauri-apps/cli@2 build --bundles app)
fi

APP_PATH="${TAURI_DIR}/target/release/bundle/macos/Jarvis Lite.app"
APP_MACOS="${APP_PATH}/Contents/MacOS"
APP_RUNTIME="${APP_PATH}/Contents/Resources/runtime"

if [[ ! -d "${APP_PATH}" ]]; then
  echo "[package-macos-dmg] ERROR: Jarvis Lite.app not found at ${APP_PATH}" >&2
  exit 1
fi

# 3. Embed MIT Node.js runtime + standalone backend + Go WhatsApp service + Panel + Chrome Extension
echo "[package-macos-dmg] [3/5] Embedding self-contained runtime into Jarvis Lite.app..."
mkdir -p "${APP_RUNTIME}"
cp "${REPO_ROOT}/packages/server/dist-bundle/server.mjs" "${APP_RUNTIME}/server.mjs"
cp "${REPO_ROOT}/packages/server/dist-bundle/mcp-stdio.mjs" "${APP_RUNTIME}/mcp-stdio.mjs"
cp "${REPO_ROOT}/services/whatsapp-service/bin/jarvis-lite-whatsapp" "${APP_RUNTIME}/jarvis-lite-whatsapp"
chmod 755 "${APP_RUNTIME}/jarvis-lite-whatsapp"
rm -rf "${APP_RUNTIME}/panel" "${APP_RUNTIME}/chrome-extension"
cp -RL "${REPO_ROOT}/apps/panel" "${APP_RUNTIME}/panel"
cp -RL "${REPO_ROOT}/packages/extension/dist" "${APP_RUNTIME}/chrome-extension"

# Embed standalone Node binary (prefer cached official arm64 node if present, else current node)
NODE_SRC=""
if [[ -n "${JARVIS_LITE_NODE_BIN:-}" && -x "${JARVIS_LITE_NODE_BIN}" ]]; then
  NODE_SRC="${JARVIS_LITE_NODE_BIN}"
elif [[ -x "/Users/eduardocarezia/Applications/Apps/jarvis-v2/showcase/tauri/src-tauri/binaries/jarvis-node-aarch64-apple-darwin" && "${DMG_ARCH}" == "arm64" ]]; then
  NODE_SRC="/Users/eduardocarezia/Applications/Apps/jarvis-v2/showcase/tauri/src-tauri/binaries/jarvis-node-aarch64-apple-darwin"
else
  NODE_SRC="$(command -v node)"
fi
cp "${NODE_SRC}" "${APP_MACOS}/jarvis-lite-node"
chmod 755 "${APP_MACOS}/jarvis-lite-node"

# 4. Sign nested executables and outer Jarvis Lite.app
echo "[package-macos-dmg] [4/5] Signing nested binaries and Jarvis Lite.app..."
SIGN_ID="${APPLE_SIGNING_IDENTITY:--}"
xattr -cr "${APP_PATH}" 2>/dev/null || true
codesign --force --sign "${SIGN_ID}" "${APP_MACOS}/jarvis-lite-node"
codesign --force --sign "${SIGN_ID}" "${APP_RUNTIME}/jarvis-lite-whatsapp"
codesign --force --sign "${SIGN_ID}" "${APP_PATH}"
codesign --verify --deep --strict "${APP_PATH}"

# Smoke-test bundled runtime version from /tmp with clean env
BUNDLED_VER="$(cd /tmp && env -i PATH=/usr/bin:/bin "${APP_MACOS}/jarvis-lite-node" "${APP_RUNTIME}/server.mjs" --version)"
echo "[package-macos-dmg]   Verified bundled runtime: ${BUNDLED_VER}"

# 5. Build drag-to-Applications .dmg + SHA256SUMS.txt
echo "[package-macos-dmg] [5/5] Creating dist-release/Jarvis-Lite-${VERSION}-${DMG_ARCH}.dmg..."
OUT_DIR="${REPO_ROOT}/dist-release"
DMG_NAME="Jarvis-Lite-${VERSION}-${DMG_ARCH}.dmg"
DMG_PATH="${OUT_DIR}/${DMG_NAME}"
mkdir -p "${OUT_DIR}"

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/jarvis-lite-dmg.XXXXXX")"
trap 'rm -rf "${WORK_TMP}"' EXIT
mkdir -p "${WORK_TMP}/dmg-root"
ditto "${APP_PATH}" "${WORK_TMP}/dmg-root/Jarvis Lite.app"
ln -s /Applications "${WORK_TMP}/dmg-root/Applications"

rm -f "${DMG_PATH}"
hdiutil create \
  -volname "Jarvis Lite ${VERSION}" \
  -srcfolder "${WORK_TMP}/dmg-root" \
  -ov \
  -format UDZO \
  -imagekey zlib-level=9 \
  "${DMG_PATH}"

hdiutil verify "${DMG_PATH}"
(cd "${OUT_DIR}" && shasum -a 256 "${DMG_NAME}" > "${OUT_DIR}/SHA256SUMS.txt")
ls -lh "${DMG_PATH}"
cat "${OUT_DIR}/SHA256SUMS.txt"
echo "[package-macos-dmg] PASS: ${DMG_PATH} pronto!"
