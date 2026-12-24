#!/bin/sh
# Tiny bootstrap: downloads the Romi-Agent release binary + SHA256SUMS, verifies, runs installer.
# Usage: sh install.sh [version]   (default: latest)
set -eu
REPO="arshia8058/Romi-Agent"
ARCH=$(uname -m); case "$ARCH" in x86_64) A=x64;; aarch64|arm64) A=arm64;; *) echo "Unsupported arch: $ARCH"; exit 1;; esac
BIN="romi-agent-linux-$A"
if [ "${1:-}" != "" ]; then BASE="https://github.com/$REPO/releases/download/$1";
else BASE="https://github.com/$REPO/releases/latest/download"; fi
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
curl -fL "$BASE/SHA256SUMS" -o "$TMP/SHA256SUMS"
cd "$TMP"
# Prefer the .tar.xz asset (~4x smaller download); fall back to the raw binary.
if command -v tar >/dev/null && command -v xz >/dev/null && curl -fsL "$BASE/$BIN.tar.xz" -o "$BIN.tar.xz"; then
  grep " $BIN.tar.xz\$" SHA256SUMS | sha256sum -c - || { echo "CHECKSUM FAILED - aborting"; exit 1; }
  tar -xJf "$BIN.tar.xz"
else
  echo "Downloading $BIN ..."
  curl -fL "$BASE/$BIN" -o "$BIN"
  grep " $BIN\$" SHA256SUMS | sha256sum -c - || { echo "CHECKSUM FAILED - aborting"; exit 1; }
fi
chmod +x "$BIN"
DEST="${ROMI_INSTALL_DIR:-/usr/local/bin}"
if [ -w "$DEST" ]; then cp "$BIN" "$DEST/romi-agent"; else sudo cp "$BIN" "$DEST/romi-agent"; fi
echo "Installed to $DEST/romi-agent - starting installer..."
exec "$DEST/romi-agent" install
