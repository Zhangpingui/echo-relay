#!/usr/bin/env bash
set -euo pipefail

APP_PATH="${1:-apps/desktop/src-tauri/target/release/bundle/macos/EchoRelay.app}"
if [ ! -d "$APP_PATH" ]; then
  echo "[sign-macos-app] App bundle not found: $APP_PATH" >&2
  exit 1
fi

IDENTITY="${ECHORELAY_CODESIGN_IDENTITY:-}"
if [ -z "$IDENTITY" ]; then
  if security find-identity -p codesigning 2>/dev/null | grep -q '"EchoRelay Local Dev"'; then
    IDENTITY="EchoRelay Local Dev"
  else
    IDENTITY="-"
  fi
fi

echo "[sign-macos-app] Signing $APP_PATH with identity: $IDENTITY"
codesign --force --deep --sign "$IDENTITY" "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"
codesign -dr - "$APP_PATH"
