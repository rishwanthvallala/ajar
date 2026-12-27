#!/bin/bash
# Build the pad's runtime, @wasmer/sdk's wasm with engine.patch and sdk.patch in
# it, in a container. The result is target/runtime/engine/: the package's pkg/ folder.
# The first build takes about ten minutes, later ones about two and a half.
#
#   pad/scripts/runtime/engine.sh
set -euo pipefail
. "$(dirname "$0")/common.sh"

patched wasmer "$WASMER_REPO" "$WASMER_COMMIT" engine.patch

# The SDK, told to take the engine from /wasmer and not from GitHub. Its
# lockfile names GitHub's, so it cannot be held to it (`--locked`).
patched sdk "$SDK_REPO" "$SDK_COMMIT" sdk.patch
python3 -I - "$WORK/sdk" <<'P'
import re, sys
root = sys.argv[1]
folders = {
    "virtual-fs": "virtual-fs", "virtual-mio": "virtual-io", "virtual-net": "virtual-net",
    "wasmer": "api", "wasmer-c-api-imports": "c-api-imports", "wasmer-config": "config",
    "wasmer-package": "package", "wasmer-types": "types", "wasmer-wasix": "wasix",
    "wasmer-wasix-types": "wasi-types",
}
manifest = f"{root}/Cargo.toml"
text = open(manifest).read()
for crate, folder in folders.items():
    text = re.sub(
        rf'(?m)^{re.escape(crate)} = \{{ git = "https://github.com/wasmerio/wasmer.git", rev = "[0-9a-f]+" \}}',
        f'{crate} = {{ path = "/wasmer/lib/{folder}" }}', text)
if "wasmerio/wasmer.git" in text:
    sys.exit("Cargo.toml names an engine crate this script does not know")
open(manifest, "w").write(text)
script = f"{root}/js/scripts/build-wasm.mjs"
text = open(script).read()
if '["--locked"]' not in text:
    sys.exit("build-wasm.mjs no longer says --locked where it did")
open(script, "w").write(text.replace('["--locked"]', "[]"))
P

podman volume create ajar-rt-cargo >/dev/null 2>&1 || true
podman volume create ajar-rt-target >/dev/null 2>&1 || true
podman run --rm -v "$WORK/sdk":/src -v "$WORK/wasmer":/wasmer -v "$HERE/std.patch":/std.patch:ro \
  -v ajar-rt-cargo:/cargo -v ajar-rt-target:/target \
  -e CARGO_HOME=/cargo -e RUSTUP_HOME=/cargo/rustup -e CARGO_TARGET_DIR=/target -e BINDGEN="$BINDGEN" \
  -w /src "$RUST_IMAGE" bash -ec '
  export PATH=/cargo/bin:/usr/local/cargo/bin:$PATH
  [ -d /cargo/rustup/toolchains ] || rustup toolchain install nightly --profile minimal --component rust-src --target wasm32-unknown-unknown --no-self-update
  # Rust keeps what it built of its own library whatever is changed there, so
  # that is dropped when the patch is another.
  futex=$(find /cargo/rustup/toolchains/nightly* -path "*/library/std/src/sys/sync/futex/wasm.rs")
  [ -e "$futex.before" ] || cp "$futex" "$futex.before"
  patch -s -o /tmp/futex.rs "$futex.before" /std.patch
  if ! cmp -s /tmp/futex.rs "$futex"; then
    cp /tmp/futex.rs "$futex"
    rm -rf /target/wasm32-unknown-unknown/release/build/std
  fi
  [ -x /cargo/bin/wasm-bindgen ] || cargo +nightly install wasm-bindgen-cli --version "$BINDGEN" --locked
  apt-get update -qq; apt-get install -y -qq nodejs npm >/dev/null
  cd js
  [ -d node_modules/binaryen ] || npm install --ignore-scripts --no-audit --no-fund --silent acorn@8.18.0 binaryen@131.0.0
  mkdir -p /src/target
  [ -e /src/target/wasm32-unknown-unknown ] || ln -s /target/wasm32-unknown-unknown /src/target/wasm32-unknown-unknown
  node scripts/build-wasm.mjs'
node "$HERE/waits.mjs" "$WORK/sdk/js/pkg/wasmer_sdk_js_bg.wasm"
rm -rf "$WORK/engine"
cp -R "$WORK/sdk/js/pkg" "$WORK/engine"
ls -l "$WORK/engine"
