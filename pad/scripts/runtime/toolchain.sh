# Sourced in the containers bash.sh and programs.sh start: the compiler, and
# the C library everything here is built with, made from /in/libc.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
{ apt-get update -qq && apt-get install -y -qq --no-install-recommends clang-18 lld-18 llvm-18 binaryen gcc libc6-dev make python3 ${PACKAGES:-}; } \
  >/tmp/apt.log 2>&1 || { cat /tmp/apt.log; exit 1; }
mkdir -p /opt/wasmer /work
tar -xzf /in/wasmer.tar.gz -C /opt/wasmer
/opt/wasmer/bin/wasmer package unpack /in/clang.webc --out-dir /work/unpack --overwrite >/tmp/unpack.log 2>&1 || { cat /tmp/unpack.log; exit 1; }
RT=/work/unpack/lib-small/clang/16/lib/wasi/libclang_rt.builtins-wasm32.a
cp -r /in/libc /work/libc
SYSROOT=/work/sysroot
# CHECK_SYMBOLS: its list of what the library takes from outside has not the
# process groups libc.patch adds.
TARGET_ARCH=wasm32 TARGET_OS=wasix make -C /work/libc -j4 CHECK_SYMBOLS=no \
  CC=clang-18 AR=llvm-ar-18 NM=llvm-nm-18 THREAD_MODEL=posix SYSROOT=$SYSROOT \
  >/tmp/libc.log 2>&1 || { tail -40 /tmp/libc.log; exit 1; }

# How a program is compiled and linked for this engine: with threads'
# instructions, its memory from outside, and what the engine calls exported.
COMPILE="-w -matomics -mbulk-memory -mmutable-globals -pthread -mthread-model posix -ftls-model=local-exec -fno-trapping-math
  -Wno-incompatible-function-pointer-types -Wno-incompatible-pointer-types -Wno-int-conversion -Wno-implicit-function-declaration
  -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS"
LINK="-nodefaultlibs -Wl,--shared-memory -Wl,--max-memory=4294967296 -Wl,--import-memory -Wl,--export-dynamic
  -Wl,--export=__heap_base -Wl,--export=__stack_pointer -Wl,--export=__data_end -Wl,--export=__wasm_init_tls
  -Wl,--export=__wasm_signal -Wl,--export=__tls_size -Wl,--export=__tls_align -Wl,--export=__tls_base
  -Wl,-z,stack-size=8388608 -Wl,--stack-first -Wl,--strip-debug"
LIBRARIES="-lwasi-emulated-mman -lwasi-emulated-process-clocks -lwasi-emulated-getpid -lc $RT"
FEATURES="--enable-threads --enable-bulk-memory --enable-mutable-globals --enable-sign-ext --enable-nontrapping-float-to-int"
COMPILE=$(echo $COMPILE) LINK=$(echo $LINK)
