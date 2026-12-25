#!/bin/bash
# Run by bash.sh, in its container.
. /recipe/toolchain.sh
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
export FLAGS="--target=wasm32-wasi --sysroot=$SYSROOT -O2 -include ./config.h -include termios.h
  -I. -I./include -I./lib -I./lib/termcap $COMPILE -DTIOCSWINSZ=0x5414 -DNEED_EXTERN_PC=1"
compile() {
  mkdir -p "$OBJ/$(dirname "$1")"
  clang-18 $FLAGS -DLOCALEDIR='"/usr/local/share/locale"' -DPACKAGE='"bash"' -DCONF_HOSTTYPE='"wasm32"' \
    -DCONF_OSTYPE='"wasi"' -DCONF_MACHTYPE='"wasm32-wasmer-wasi"' -DCONF_VENDOR='"wasmer"' -c "$1.c" -o "$OBJ/$1.o"
}
export -f compile
echo "$NAMES" | xargs -P 4 -I{} bash -c 'compile {}'
cd $OBJ
clang-18 --target=wasm32-wasi --sysroot=$SYSROOT -matomics -mbulk-memory $(echo "$NAMES" | sed 's/$/.o/') $LIBRARIES $LINK -o /work/raw.wasm

# --fpcast-emu: bash calls functions through pointers of another type, in its
# unwind-protects above all, which WebAssembly traps on. --asyncify: fork and
# longjmp unwind the stack with it.
wasm-opt -O2 --fpcast-emu --asyncify $FEATURES --strip-debug /work/raw.wasm -o /work/bash.wasm

# Not tried here: it asks the engine for process groups, which Wasmer's CLI has
# none of. pad/scripts/shell-check.mjs is what tries it.
cp /work/bash.wasm /out/bash.wasm
