#!/usr/bin/env bash
# Build release tarballs for whatever targets this machine can produce.
#
#   ./scripts/dist.sh            # host target only
#   ./scripts/dist.sh --all      # every target with a toolchain installed
#
# Output lands in dist/ as ajar-<target>.tar.gz plus a .sha256 beside each,
# which is exactly the layout install.sh expects.

set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"

OUT=dist
mkdir -p "$OUT"

# On Linux, the static build: it is what install.sh fetches, because it runs
# on any distribution. Needs `rustup target add <arch>-unknown-linux-musl`
# and musl-tools.
host_target() {
    rustc -vV | awk '/^host: /{print $2}' | sed 's/-linux-gnu$/-linux-musl/'
}

candidates() {
    if [ "${1:-}" = "--all" ]; then
        printf '%s\n' \
            aarch64-apple-darwin \
            x86_64-apple-darwin \
            x86_64-unknown-linux-musl \
            aarch64-unknown-linux-musl
    else
        host_target
    fi
}

checksum() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d' ' -f1
    else
        shasum -a 256 "$1" | cut -d' ' -f1
    fi
}

built=0
for target in $(candidates "${1:-}"); do
    if ! rustc --print target-list | grep -qx "$target"; then
        echo "  skip  $target — unknown to this rustc"
        continue
    fi
    if [ ! -d "$(rustc --print sysroot)/lib/rustlib/$target/lib" ]; then
        echo "  skip  $target — no toolchain (rustup target add $target)"
        continue
    fi
    # What cargo says is shown when it stops: a mistake in the code was a
    # "no toolchain" here, and a release one tarball short.
    if ! said=$(cargo build --locked --release --target "$target" -p ajar 2>&1); then
        echo "$said" | grep -A 6 '^error' | head -n 30 >&2 || echo "$said" | tail -n 10 >&2
        [ "$target" != "$(host_target)" ] || exit 1
        echo "  skip  $target — cargo stopped, as above; it needs a linker for it"
        continue
    fi

    bin="target/$target/release/ajar"
    tarball="$OUT/ajar-$target.tar.gz"
    tar -czf "$tarball" -C "$(dirname "$bin")" ajar
    checksum "$tarball" > "$tarball.sha256"
    echo "  ok    $tarball  ($(checksum "$tarball" | cut -c1-12)…)"
    built=$((built + 1))
done

if [ "$built" -eq 0 ]; then
    echo "  nothing built" >&2
    exit 1
fi

echo
echo "  test the installer against these without publishing anything:"
echo "      AJAR_DIST=\$PWD/$OUT AJAR_BIN_DIR=/tmp/ajar-bin sh install.sh"
