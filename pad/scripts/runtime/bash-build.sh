#!/bin/bash
# Run by bash.sh, in its container.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
{ apt-get update -qq && apt-get install -y -qq --no-install-recommends clang-18 lld-18 llvm-18 binaryen gcc libc6-dev; } \
  >/tmp/apt.log 2>&1 || { cat /tmp/apt.log; exit 1; }
mkdir -p /opt/wasmer /work
tar -xzf /in/wasmer.tar.gz -C /opt/wasmer
WASMER=/opt/wasmer/bin/wasmer
$WASMER package unpack /in/clang.webc --out-dir /work/unpack --overwrite >/tmp/unpack.log 2>&1 || { cat /tmp/unpack.log; exit 1; }
SYSROOT=/work/unpack/sysroot32
RT=/work/unpack/lib-small/clang/16/lib/wasi/libclang_rt.builtins-wasm32.a
cp -r /in/bash /work/bash
cd /work/bash

# What bash's own build makes, and the source leaves out.
sed 's,@DEBUGGER_START_FILE@,/usr/local/share/bashdb/bashdb-main.inc,' pathnames.h.in > pathnames.h
gcc -w -DHAVE_CONFIG_H -DBUILDTOOL -DCROSS_COMPILING -I. -Iinclude -o /tmp/mksyntax mksyntax.c
/tmp/mksyntax -o syntax.c
gcc -w -DBUILDTOOL -DHAVE_CONFIG_H -I. -Iinclude -Ilib -o /tmp/mksignames support/mksignames.c support/signames.c
/tmp/mksignames lsignames.h
PATCH=$(sed -n 's/#define PATCHLEVEL //p' patchlevel.h)
cat > version.h <<H
#define DISTVERSION "5.1"
#define BUILDVERSION 1
#define RELSTATUS "release"
#define DEFAULT_COMPAT_LEVEL 51
#define SCCSVERSION "@(#)Bash version 5.1.$PATCH(1) release GNU"
H

# Every object the Makefile names, except bash's getcwd: the C library's works.
NAMES=$({ sed -n '/^SRC = /,/^$/p' Makefile | tr -d '\\' | sed 's/SRC =//' | tr -s ' \t\n' '\n' | grep -v '^$'
  sed -n '/^OBJS = /,/^$/p' Makefile | tr -d '\\' | grep -oE '[a-z_/A-Z0-9.-]+\.o' | sed 's/\.o$//'
  echo shell; } | grep -vx 'lib/sh/getcwd' | sort -u)
export OBJ=/work/obj
export FLAGS="--target=wasm32-wasi --sysroot=$SYSROOT -O2 -w -include ./config.h -include termios.h
  -I. -I./include -I./lib -I./lib/termcap
  -Wno-incompatible-function-pointer-types -Wno-incompatible-pointer-types -Wno-int-conversion -Wno-implicit-function-declaration
  -matomics -mbulk-memory -mmutable-globals -pthread -mthread-model posix -ftls-model=local-exec -fno-trapping-math
  -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS
  -DTIOCSWINSZ=0x5414 -DNEED_EXTERN_PC=1"
compile() {
  mkdir -p "$OBJ/$(dirname "$1")"
  clang-18 $FLAGS -DLOCALEDIR='"/usr/local/share/locale"' -DPACKAGE='"bash"' -DCONF_HOSTTYPE='"wasm32"' \
    -DCONF_OSTYPE='"wasi"' -DCONF_MACHTYPE='"wasm32-wasmer-wasi"' -DCONF_VENDOR='"wasmer"' -c "$1.c" -o "$OBJ/$1.o"
}
export -f compile
echo "$NAMES" | xargs -P 4 -I{} bash -c 'compile {}'
cd $OBJ
clang-18 --target=wasm32-wasi --sysroot=$SYSROOT -nodefaultlibs -matomics -mbulk-memory $(echo "$NAMES" | sed 's/$/.o/') -lc $RT \
  -Wl,--shared-memory -Wl,--max-memory=4294967296 -Wl,--import-memory -Wl,--export-dynamic \
  -Wl,--export=__heap_base -Wl,--export=__stack_pointer -Wl,--export=__data_end -Wl,--export=__wasm_init_tls \
  -Wl,--export=__wasm_signal -Wl,--export=__tls_size -Wl,--export=__tls_align -Wl,--export=__tls_base \
  -Wl,-z,stack-size=8388608 -Wl,--stack-first -Wl,--strip-debug -o /work/raw.wasm

# --fpcast-emu: bash calls functions through pointers of another type, in its
# unwind-protects above all, which WebAssembly traps on. --asyncify: fork and
# longjmp unwind the stack with it.
wasm-opt -O2 --fpcast-emu --asyncify --enable-threads --enable-bulk-memory --enable-mutable-globals \
  --enable-sign-ext --enable-nontrapping-float-to-int --strip-debug /work/raw.wasm -o /work/bash.wasm

# Before it leaves: it runs, and its functions return.
got=$($WASMER run -q /work/bash.wasm -- -c 'f(){ local a=$1; echo $a; return 3; }; f x; echo $? $(echo sub)' | tr '\n' ' ')
[ "$got" = "x 3 sub " ] || { echo "bash ran wrong: $got" >&2; exit 1; }
cp /work/bash.wasm /out/bash.wasm
