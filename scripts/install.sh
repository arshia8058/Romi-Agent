#!/bin/sh
# Romi-Agent bootstrap installer.
# Download romi-agent.zip from GitHub Releases, extract it on the server, run:
#   sh install.sh
# It downloads the correct binary for this machine, verifies its SHA-256,
# installs it, and starts the interactive installer (Bot Token + User ID).
# Usage: sh install.sh [version]   (default: version.txt next to this script, else latest)
set -eu
REPO="arshia8058/Romi-Agent"
ARCH=$(uname -m); case "$ARCH" in x86_64) A=x64;; aarch64|arm64) A=arm64;; *) echo "Unsupported arch: $ARCH"; exit 1;; esac
BIN="romi-agent-linux-$A"
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
VER="${1:-}"
if [ -z "$VER" ] && [ -f "$DIR/version.txt" ]; then VER=$(tr -d ' \t\r\n' < "$DIR/version.txt"); fi
if [ -n "$VER" ]; then BASE="https://github.com/$REPO/releases/download/$VER";
else BASE="https://github.com/$REPO/releases/latest/download"; fi
command -v curl >/dev/null || { echo "curl is required: sudo apt-get install -y curl"; exit 1; }
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
echo "Downloading Romi-Agent ${VER:-latest} for $A ..."
curl -fL "$BASE/SHA256SUMS" -o "$TMP/SHA256SUMS"
cd "$TMP"
# Prefer the .tar.xz asset (smallest download); fall back to the raw binary.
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
mkdir -p "$DEST" 2>/dev/null || true
if [ -w "$DEST" ]; then cp "$BIN" "$DEST/romi-agent";
elif command -v sudo >/dev/null; then sudo cp "$BIN" "$DEST/romi-agent";
else echo "Cannot write to $DEST and sudo is not available. Re-run as root, or set ROMI_INSTALL_DIR to a writable directory."; exit 1; fi
echo "Installed to $DEST/romi-agent - starting installer..."
exec "$DEST/romi-agent" install
