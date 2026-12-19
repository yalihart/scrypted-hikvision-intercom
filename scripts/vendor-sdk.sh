#!/usr/bin/env bash
# Copies the HCNetSDK Linux libraries into fs/vendor/hcnetsdk/<platform>-<arch> so the
# build bundles them, then checks them against vendor-sdk.sha256.
#
# The libraries are Hikvision's proprietary files (see fs/vendor/hcnetsdk/NOTICE). They
# are kept out of git on purpose; run this before `npm run build`.
#
# Usage: scripts/vendor-sdk.sh <folder with lib-aarch64/ and lib-amd64/>
set -euo pipefail
src="${1:?usage: scripts/vendor-sdk.sh <folder with lib-aarch64 and lib-amd64>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
dest="$root/fs/vendor/hcnetsdk"

copy() {
    local from="$src/$1" to="$dest/$2"
    [ -f "$from/libhcnetsdk.so" ] || { echo "missing $from/libhcnetsdk.so" >&2; exit 1; }
    rm -rf "$to"
    mkdir -p "$to"
    # The whole folder as shipped: the SDK loads parts of it by name at run time, and the
    # spike was proven against the complete set.
    cp -a "$from"/lib*.so* "$from/HCNetSDKCom" "$from/HCNetSDK_Log_Switch.xml" "$to/"
}

copy lib-aarch64 linux-arm64
copy lib-amd64 linux-x64
(cd "$dest" && sha256sum -c --quiet "$root/scripts/vendor-sdk.sha256")
echo "HCNetSDK vendored into $dest"
