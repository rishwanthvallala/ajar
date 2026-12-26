#!/usr/bin/env bash
# Litestream, the version and the bytes named here, for Linux on arm64 (the box)
# or x86_64 (CI). Says where it is. It is only fetched and looked at on a Mac,
# never run there.
#
#   deploy/backup/fetch-litestream.sh arm64
#
# To move it: a release at least a week old, its two sums from the release's
# page, and deploy/backup/check.sh, which runs the real one.
set -euo pipefail
cd "$(dirname "$0")/../.."
VERSION=0.5.21
case "${1:-}" in
    arm64 | aarch64) arch=arm64 sum=9633042e7586712b44412c8e4326175cb27ffd23f44696a2cea82100685be066 ;;
    x86_64 | amd64) arch=x86_64 sum=c6bf22d41d4d33a1b7bdcab72babba74f412d20b3404ac4079dd32902c914cb6 ;;
    *) echo "usage: $0 arm64|x86_64" >&2; exit 2 ;;
esac
into="target/litestream/$VERSION-$arch"
if [ ! -f "$into/litestream" ]; then
    mkdir -p "$into"
    curl -fsSL --retry 3 -m 300 -o "$into/fetched" \
        "https://github.com/benbjohnson/litestream/releases/download/v$VERSION/litestream-$VERSION-linux-$arch.tar.gz"
    have=$( (sha256sum "$into/fetched" 2>/dev/null || shasum -a 256 "$into/fetched") | cut -d' ' -f1)
    if [ "$have" != "$sum" ]; then
        rm -f "$into/fetched"
        echo "litestream $VERSION for $arch is not the bytes it was: $have" >&2
        exit 1
    fi
    tar -xzf "$into/fetched" -C "$into" litestream
    rm -f "$into/fetched"
fi
echo "$into/litestream"
