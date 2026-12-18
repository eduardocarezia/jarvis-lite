#!/usr/bin/env bash
# Copyright (c) 2026 Eduardo Carezia / Automatiza AI
# SPDX-License-Identifier: MIT
#
# Builds a 100% self-contained MIT macOS Jarvis.app + dist-release/Jarvis-<ver>-<arch>.dmg.
# Zero Node.js, zero Go, zero Swift toolchain required on the user's machine!
# All Mach-O executables are placed cleanly in Contents/MacOS/ (zero AGPL / showcase paths).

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

for cmd in node pnpm go cargo swift hdiutil codesign shasum ditto; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "[package-macos-dmg] ERROR: Required tool '${cmd}' not found in PATH." >&2
    exit 1
  fi
done

VERSION="$(node -e "const fs=require('fs'); console.log(JSON.parse(fs.readFileSync(process.argv[1],'utf8')).version || '1.1.0');" "${REPO_ROOT}/package.json")"
ARCH="$(uname -m)"
DMG_ARCH="${ARCH}"
if [[ "${ARCH}" == "arm64" || "${ARCH}" == "aarch64" ]]; then
  DMG_ARCH="arm64"
fi

echo "[package-macos-dmg] Building Jarvis v${VERSION} (${DMG_ARCH})..."

# 1. Build TS packages, Chrome extension, static Go WhatsApp binary, Swift desktop helper, and standalone bundle
echo "[package-macos-dmg] [1/5] Building workspace + WhatsApp + Desktop Swift helper + bundle..."
(cd "${REPO_ROOT}" && pnpm build)

# 2. Build Tauri v2 Jarvis.app
echo "[package-macos-dmg] [2/5] Building Tauri v2 Jarvis.app..."
if command -v cargo-tauri >/dev/null 2>&1 || cargo tauri --version >/dev/null 2>&1; then
  (cd "${DESKTOP_DIR}" && cargo tauri build --bundles app)
else
  (cd "${DESKTOP_DIR}" && pnpm dlx @tauri-apps/cli@2 build --bundles app)
fi

APP_PATH="${TAURI_DIR}/target/release/bundle/macos/Jarvis.app"
APP_MACOS="${APP_PATH}/Contents/MacOS"
APP_RUNTIME="${APP_PATH}/Contents/Resources/runtime"

if [[ ! -d "${APP_PATH}" ]]; then
  echo "[package-macos-dmg] ERROR: Jarvis.app not found at ${APP_PATH}" >&2
  exit 1
fi

# 3. Embed Mach-O binaries in Contents/MacOS/ (Apple notarization compliant) + assets in Resources/runtime
echo "[package-macos-dmg] [3/5] Embedding self-contained runtime into Jarvis.app..."
mkdir -p "${APP_RUNTIME}"
cp "${REPO_ROOT}/packages/server/dist-bundle/server.mjs" "${APP_RUNTIME}/server.mjs"
cp "${REPO_ROOT}/packages/server/dist-bundle/mcp-stdio.mjs" "${APP_RUNTIME}/mcp-stdio.mjs"

cp "${REPO_ROOT}/services/whatsapp-service/bin/jarvis-lite-whatsapp" "${APP_MACOS}/jarvis-lite-whatsapp"
chmod 755 "${APP_MACOS}/jarvis-lite-whatsapp"

cp "${REPO_ROOT}/services/desktop-service/macos/.build/release/jarvis-desktop-macos" "${APP_MACOS}/jarvis-desktop-macos"
chmod 755 "${APP_MACOS}/jarvis-desktop-macos"

rm -rf "${APP_RUNTIME}/panel" "${APP_RUNTIME}/chrome-extension"
cp -RL "${REPO_ROOT}/apps/panel" "${APP_RUNTIME}/panel"
cp -RL "${REPO_ROOT}/packages/extension/dist" "${APP_RUNTIME}/chrome-extension"

# Embed standalone Node binary (official env override or system node — ZERO external AGPL paths!)
NODE_SRC="${JARVIS_NODE_BIN:-${JARVIS_LITE_NODE_BIN:-$(command -v node)}}"
cp "${NODE_SRC}" "${APP_MACOS}/jarvis-node"
chmod 755 "${APP_MACOS}/jarvis-node"

# 4. Sign nested executables and outer Jarvis.app
echo "[package-macos-dmg] [4/5] Signing nested binaries and Jarvis.app..."
SIGN_ID="${APPLE_SIGNING_IDENTITY:--}"
SIGN_FLAGS=(--force --sign "${SIGN_ID}")
if [[ "${SIGN_ID}" != "-" ]]; then
  SIGN_FLAGS+=(--options runtime --timestamp)
fi

xattr -cr "${APP_PATH}" 2>/dev/null || true
codesign "${SIGN_FLAGS[@]}" "${APP_MACOS}/jarvis-node"
codesign "${SIGN_FLAGS[@]}" "${APP_MACOS}/jarvis-lite-whatsapp"
codesign "${SIGN_FLAGS[@]}" "${APP_MACOS}/jarvis-desktop-macos"
codesign "${SIGN_FLAGS[@]}" "${APP_PATH}"
codesign --verify --deep --strict "${APP_PATH}"

# Smoke-test bundled runtime & desktop helper cleanly
BUNDLED_VER="$(cd /tmp && env -i PATH=/usr/bin:/bin "${APP_MACOS}/jarvis-node" "${APP_RUNTIME}/server.mjs" --version)"
DESKTOP_VER="$(cd /tmp && env -i PATH=/usr/bin:/bin "${APP_MACOS}/jarvis-desktop-macos" --version)"
echo "[package-macos-dmg]   Verified bundled server:  ${BUNDLED_VER}"
echo "[package-macos-dmg]   Verified desktop helper:  ${DESKTOP_VER}"

# 5. Build drag-to-Applications .dmg + SHA256SUMS.txt
echo "[package-macos-dmg] [5/5] Creating dist-release/Jarvis-${VERSION}-${DMG_ARCH}.dmg..."
OUT_DIR="${REPO_ROOT}/dist-release"
DMG_NAME="Jarvis-${VERSION}-${DMG_ARCH}.dmg"
DMG_PATH="${OUT_DIR}/${DMG_NAME}"
mkdir -p "${OUT_DIR}"

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/jarvis-dmg.XXXXXX")"
trap 'rm -rf "${WORK_TMP}"' EXIT
mkdir -p "${WORK_TMP}/dmg-root"
ditto "${APP_PATH}" "${WORK_TMP}/dmg-root/Jarvis.app"
ln -s /Applications "${WORK_TMP}/dmg-root/Applications"

rm -f "${DMG_PATH}"
hdiutil create \
  -volname "Jarvis ${VERSION}" \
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
