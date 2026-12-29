#!/bin/bash
# Run by programs.sh, in its container.
PACKAGES="xz-utils patch g++ ncurses-bin ncurses-term pkg-config zlib1g-dev python3"
. /recipe/toolchain.sh
. /recipe/programs.env
export SOURCE_DATE_EPOCH=1766620800    # what vim says it was compiled at
[ $# -gt 0 ] || set -- make git vim less perl procps lua zsh man

HOST=wasm32-unknown-wasi
FLAGS="-O2 $COMPILE"
compile="clang-18 --target=wasm32-wasi --sysroot=$SYSROOT"
$compile $FLAGS -c /recipe/programs/compat.c -o /work/compat.o
LIBRARIES="/work/compat.o $LIBRARIES"

# unpack <name>: its source, in /work/<name>.
unpack() {
  mkdir -p "/work/$1"
  tar -xf /in/sources/"$1"-[0-9]* -C "/work/$1" --strip-components 1 --no-same-owner
}
# logged <file> <command...>: quiet, unless it fails.
logged() {
  local log=$1
  shift
  "$@" >"$log" 2>&1 || { grep -nE 'error|undefined symbol|Error [0-9]' "$log" | head -30; tail -5 "$log"; exit 1; }
}
# finish <built> <name> [--asyncify]: with which fork and longjmp unwind the
# stack, at nearly twice the size. make does neither: it spawns. (The option goes
# to wasm-opt as it is, so less gives its own.)
finish() {
  wasm-opt -O2 ${3:-} $FEATURES --strip-debug "$1" -o "/out/$2.wasm"
}
# configure <more...>: a GNU configure, for this compiler.
configure() {
  CC="$compile" AR=llvm-ar-18 RANLIB=llvm-ranlib-18 CFLAGS="$FLAGS" CPPFLAGS="${INCLUDE:-}" LDFLAGS="$LINK ${SEARCH:-}" LIBS="$LIBRARIES" \
    ./configure --host=$HOST --prefix=/usr "$@"
}

terminal() {
  [ ! -d /work/ncurses ] || return 0
  # The terminals a pad is ever told it is, built in: there is no database here.
  unpack ncurses
  cd /work/ncurses
  logged conf.log configure --prefix=/work/tinfo --build="$(uname -m)-unknown-linux-gnu" --with-build-cc=gcc \
    --with-build-cflags= --with-build-ldflags= --with-build-libs= --without-shared --without-debug --without-ada \
    --without-cxx --without-cxx-binding --without-manpages --without-tests --without-progs --with-termlib \
    --enable-widec --enable-overwrite --disable-db-install --disable-stripping \
    --with-fallbacks=xterm-256color,xterm,screen-256color,tmux-256color,vt100,linux,dumb,ansi \
    --with-default-terminfo-dir=/usr/share/terminfo --with-tic-path="$(command -v tic)" --with-infocmp-path="$(command -v infocmp)"
  logged build.log make -j4 libs
  logged inst.log make install.libs install.includes
}

build_make() {
  unpack make
  cd /work/make
  # A name in a folder is of any length here, where Linux declares 256; and
  # clang calls a WebAssembly main with two arguments.
  sed -i 's/sizeof (\*d) - sizeof (d->d_name) + len;/sizeof (*d) + len;/' src/dir.c
  sed -i 's/^main (int argc, char \*\*argv, char \*\*envp)$/main (int argc, char **argv)/; s/^  int makefile_status = MAKE_SUCCESS;$/  char **envp = environ;\n&/' src/main.c
  logged conf.log configure --disable-nls --without-guile --disable-load --enable-posix-spawn --disable-dependency-tracking \
    ac_cv_func_mkfifo=no make_cv_sys_gnu_glob=no
  # --output-sync needs file locks, of which there are none.
  logged build.log make -j4 CFLAGS="$FLAGS -DNO_OUTPUT_SYNC"
  finish make make
}

zlib() {
  [ ! -d /work/zlib ] || return 0
  unpack zlib
  cd /work/zlib
  for f in *.c; do $compile $FLAGS -DHAVE_UNISTD_H -c "$f"; done
  llvm-ar-18 rc libz.a ./*.o
}

build_git() {
  zlib
  unpack git
  cd /work/git
  # Any file can be run here, so none is refused for having no such mode.
  sed -i 's/^\treturn st.st_mode & S_IXUSR;$/\treturn S_IXUSR;/' run-command.c
  cat > config.mak <<M
CC = $compile
AR = llvm-ar-18
CFLAGS = $FLAGS -include /recipe/programs/compat.h -I/work/zlib
LDFLAGS = $LINK -L/work/zlib
EXTLIBS = $LIBRARIES
NO_OPENSSL = 1
NO_CURL = 1
NO_EXPAT = 1
NO_GETTEXT = 1
NO_PERL = 1
NO_PYTHON = 1
NO_TCLTK = 1
NO_ICONV = 1
NO_MMAP = 1
NO_PTHREADS = 1
NO_UNIX_SOCKETS = 1
NO_IPV6 = 1
NO_REGEX = NeedsStartEnd
NO_NSEC = 1
NO_RUST = 1
NO_INSTALL_HARDLINKS = 1
OBJECT_CREATION_USES_RENAMES = 1
CSPRNG_METHOD = getentropy
SHELL_PATH = /bin/bash
prefix = /usr
gitexecdir = /usr/libexec/git-core
template_dir = /usr/share/git-core/templates
sysconfdir = /etc
DEFAULT_PAGER = less
DEFAULT_EDITOR = nano
M
  logged build.log make -j4 uname_S=WASIX uname_O=WASIX uname_M=wasm32 git
  finish git git --asyncify
  rm -rf /out/git
  mkdir -p /out/git/templates/info
  cp --no-preserve=mode templates/info/exclude /out/git/templates/info/exclude
  cp --no-preserve=mode templates/description /out/git/templates/description
}

build_less() {
  terminal
  unpack less
  cd /work/less
  # It leaves its signal handlers with a longjmp, which unwinding the stack
  # cannot do from inside one: the browser's own exceptions can.
  local throws="-mllvm -wasm-enable-sjlj -mexception-handling"
  $compile $FLAGS $throws -c /recipe/programs/longjmp.c -o longjmp.o
  INCLUDE="-I/work/tinfo/include -D_setjmp=setjmp -D_longjmp=longjmp" SEARCH=-L/work/tinfo/lib logged conf.log configure --sysconfdir=/etc --with-editor=nano
  logged build.log make -j4 less CFLAGS="$FLAGS $throws" LIBS="longjmp.o -ltinfow $LIBRARIES"
  finish less less --enable-exception-handling
}

build_vim() {
  terminal
  unpack vim
  cd /work/vim/src
  # Asked not to wait, it takes the time gone by from 0, and -1 is for ever: with a
  # millisecond gone it sat there until the next key, on its way out or stopped by ctrl-z.
  sed -i 's/^\t    wait_time -= elapsed_time;$/&\n\t    if (wait_time < 0) wait_time = 0;/' ui.c
  grep -q 'if (wait_time < 0) wait_time = 0;' ui.c
  # What its configure would run a program to find out.
  export ac_cv_type_rlim_t=yes ac_cv_type_stack_t=yes ac_cv_small_wchar_t=no vim_cv_toupper_broken=no vim_cv_terminfo=yes \
    vim_cv_tgetent=zero vim_cv_getcwd_broken=no vim_cv_stat_ignores_slash=no vim_cv_memmove_handles_overlap=yes \
    vim_cv_bcopy_handles_overlap=yes vim_cv_memcpy_handles_overlap=yes vim_cv_tty_group=tty vim_cv_tty_mode=0620 \
    vim_cv_ipv4_networking=no vim_cv_ipv6_networking=no vim_cv_timer_create=no vim_cv_timer_create_with_lrt=no \
    vim_cv_uname_output=WASIX vim_cv_uname_r_output= vim_cv_uname_m_output=wasm32
  INCLUDE=-I/work/tinfo/include SEARCH=-L/work/tinfo/lib logged conf.log configure --with-features=normal --with-tlib=tinfow \
    --disable-gui --without-x --disable-nls --disable-netbeans --disable-channel --disable-terminal --disable-selinux \
    --disable-gpm --disable-sysmouse --disable-acl --disable-canberra --disable-libsodium
  logged build.log make -j4 vim
  finish vim vim --asyncify
  rm -rf /out/vim
  mkdir -p /out/vim/tutor
  cd ../runtime
  cp -r --no-preserve=mode autoload colors compiler doc ftplugin import indent macros pack plugin syntax ./*.vim /out/vim/
  cp --no-preserve=mode tutor/tutor tutor/tutor1 tutor/tutor2 tutor/tutor.vim tutor/tutor.tutor /out/vim/tutor/ 2>/dev/null || true
  cd /out/vim
  rm -rf doc/*.1 doc/*.man doc/*UTF-8* doc/*.awk doc/*.pl doc/*.py doc/doctags.* doc/tagsrch.txt syntax/testdir syntax/generator indent/testdir colors/tools
  find . \( -name Makefile -o -name 'README*' \) -delete
}

build_procps() {
  terminal
  unpack procps
  cd /work/procps
  sed -i -E 's/clock_gettime\(CLOCK_BOOTTIME, /since_boot(/' library/pids.c library/uptime.c src/top/top.c
  # Of terminals there is the one, which no file here has the number of.
  sed -i 's|^  if(dev == 0u) goto no_tty;$|&\n  if(dev == makedev(4, 1)) { strcpy(tmp, "/dev/tty1"); goto abbrev; }|; s|^#include "misc.h"$|#include <sys/sysmacros.h>\n&|' library/devname.c
  # There are no file locks to look for, which pgrep --logpidfile would.
  sed -i -E '/^static int has_(flock|fcntl)/,/^}/c static int has_lock(int fd) { return 0; }' src/pgrep.c
  sed -i -E 's/has_(flock|fcntl)\(/has_lock(/g; 0,/^static int has_lock.*$/{//d}' src/pgrep.c
  # libtool wants a library where the rest take an object.
  llvm-ar-18 rc libcompat.a /work/compat.o
  LIBRARIES="-L$PWD -lcompat ${LIBRARIES#/work/compat.o}" FLAGS="$FLAGS -I/recipe/programs/procps -include /recipe/programs/procps/linux.h" INCLUDE=-I/work/tinfo/include SEARCH=-L/work/tinfo/lib \
    NCURSES_CFLAGS=-I/work/tinfo/include NCURSES_LIBS="-lncursesw -ltinfow" \
    logged conf.log configure --disable-shared --enable-static --disable-nls --disable-kill --disable-w --disable-pidwait \
    --disable-numa --without-systemd --disable-modern-top ac_cv_func_malloc_0_nonnull=yes ac_cv_func_realloc_0_nonnull=yes
  local programs="src/ps/pscommand src/top/top src/free src/uptime src/pgrep src/pidof src/vmstat"
  logged build.log make -j4 $programs
  rm -rf /out/procps
  mkdir -p /out/procps
  for program in $programs; do finish $program procps/$(basename $program); done
}

build_zsh() {
  terminal
  unpack zsh
  cd /work/zsh
  # A function called through a pointer must have the pointer's type, or the
  # program ends there; these take less than they are given.
  sed -i -E 's/\(Hookfn\) (accept_last|invalidate_list)\)/\1_hook)/; s/^static struct builtin bintab\[\] = \{$/static int accept_last_hook(Hookdef h, void *d) { return accept_last(); }\nstatic int invalidate_list_hook(Hookdef h, void *d) { return invalidate_list(); }\n&/' Src/Zle/complete.c
  sed -i -E 's/\(TableFunc\) shempty/shempty_table/; s/\(AddNodeFunc\) shempty/shempty_add/; s/\(RemoveNodeFunc\) shempty/shempty_remove/; s/\(FreeNodeFunc\) shempty/shempty_free/; s|^/\* Empty dummy function for special hash parameters\. \*/$|&\nstatic void shempty_table(HashTable t) {}\nstatic void shempty_add(HashTable t, char *n, void *d) {}\nstatic HashNode shempty_remove(HashTable t, const char *n) { return NULL; }\nstatic void shempty_free(HashNode n) {}|' Src/params.c
  # Which locks its history only if told to, and is then told it cannot be.
  FLAGS="$FLAGS -DF_RDLCK=0 -DF_WRLCK=1 -DF_UNLCK=2 -DF_SETLK=6 -DF_SETLKW=7" INCLUDE=-I/work/tinfo/include SEARCH=-L/work/tinfo/lib logged conf.log configure --disable-dynamic --disable-gdbm --disable-cap \
    --disable-pcre --enable-multibyte --with-term-lib=tinfow --enable-etcdir=/etc --enable-fndir=/usr/share/zsh/5.9/functions \
    --enable-function-subdirs=no --enable-site-fndir=no
  # Nothing is loaded later, so what is worth having is built in.
  sed -i -E '/^name=zsh\/(datetime|mapfile|mathfunc|nearcolor|param\/private|regex|stat|system|zprof|zselect) /s/link=no/link=static/' config.modules
  logged build.log make -j4
  finish Src/zsh zsh --asyncify
  logged inst.log make install.fns DESTDIR=/work/zsh-files
  rm -rf /out/zsh
  mkdir -p /out/zsh
  cp -r --no-preserve=mode /work/zsh-files/usr/share/zsh/5.9/functions /out/zsh/functions
}

build_lua() {
  unpack lua
  cd /work/lua/src
  logged build.log make -j4 lua luac CC="$compile" AR="llvm-ar-18 rcu" RANLIB=llvm-ranlib-18 CFLAGS="$FLAGS -DLUA_USE_POSIX -DLUA_COMPAT_5_3 -D_setjmp=setjmp -D_longjmp=longjmp" LDFLAGS="$LINK" LIBS="$LIBRARIES"
  rm -rf /out/lua
  mkdir -p /out/lua
  finish lua lua/lua --asyncify
  finish luac lua/luac --asyncify
}

build_man() {
  zlib
  unpack man
  cp -r /work/man /work/man-here
  cd /work/man
  # There is no fchdir: back to where it was by name.
  sed -i 's/^\tstartdir = open(".", O_RDONLY | O_DIRECTORY);$/\tstartdir = getcwd(startname, sizeof startname) ? 0 : -1;/
    s/(void)fchdir(startdir);/(void)chdir(startname);/; s/^\t\tclose(startdir);$//
    s/^#include "mansearch.h"$/&\nstatic char startname[4096];/' main.c
  # Its configure runs what it compiles, to learn what the C library has.
  {
    printf '%s="%s"\n' CC "$compile" CFLAGS "$FLAGS -I/work/zlib" LDFLAGS "$LINK -L/work/zlib $LIBRARIES" \
      AR llvm-ar-18 OSENUM MANDOC_OS_OTHER UTF8_LOCALE C.UTF-8 STATIC ""
    printf 'HAVE_%s=1\n' ATTRIBUTE ENDIAN GETLINE GETSUBOPT ISBLANK LESS_T MKDTEMP MKSTEMPS NANOSLEEP NTOHL O_DIRECTORY \
      PATH_MAX REALLOCARRAY REWB_SYSV STRCASESTR STRLCAT STRLCPY STRNDUP STRPTIME STRSEP VASPRINTF WCHAR
    printf 'HAVE_%s=0\n' CMSG DIRENT_NAMLEN EFTYPE ERR FTS FTS_COMPARE_CONST OHASH PLEDGE PROGNAME RECALLOCARRAY \
      RECVMSG REWB_BSD SANDBOX_INIT STRINGLIST STRTONUM SYS_ENDIAN
    printf 'MANPATH_%s=/usr/share/man\n' DEFAULT BASE
  } >configure.local
  logged conf.log ./configure
  logged build.log make -j4 mandoc
  finish mandoc man --asyncify
  # The pages, and the index of them for `man -k`, by a mandoc of this machine's.
  cd /work/man-here
  printf 'CFLAGS="-O1 -w"\nSTATIC=\n' >configure.local
  logged conf.log ./configure
  logged build.log make -j4 mandoc
  ln -s mandoc makewhatis
  mkdir -p /work/debian
  for deb in /in/sources/man/*.deb; do
    dpkg-deb --fsys-tarfile "$deb" | tar -x -C /work/debian --wildcards './usr/share/man/man[12357]/*'
  done
  rm -rf /out/man
  mkdir -p /out/man
  python3 -I /recipe/programs/manpages.py /work/debian/usr/share/man /out/man
  ./makewhatis /out/man
}

build_perl() {
  unpack perl
  unpack perl-cross
  cd /work/perl
  cp -r ../perl-cross/. .
  sed -i '/^PP_wrapped(pp_sselect/e cat /recipe/programs/perl-select.c' pp_sys.c
  grep -q '^select_bits' pp_sys.c
  # Its configure takes a compiler of one word, tries it without the linker's
  # options, and reads a type's size out of a Linux object file.
  cat > /work/cc <<C
#!/bin/bash
exec $compile -nodefaultlibs -Wl,--shared-memory,--max-memory=4294967296,--import-memory -Wno-unused-command-line-argument "\$@"
C
  chmod +x /work/cc
  mkdir -p /work/root
  ln -sfn $SYSROOT /work/root/usr
  ln -sfn $SYSROOT/include /work/root/include
  ln -sfn $SYSROOT/lib /work/root/lib
  # The lc_all ones: how this C library writes LC_ALL when its parts differ.
  # `re` is a second copy of the regular expressions, for debugging them, and
  # cannot be linked beside the first; its Perl half works without.
  logged conf.log ./configure --target=$HOST --with-cc=/work/cc --host-cc=gcc -Dar=llvm-ar-18 -Dnm=llvm-nm-18 \
    -Dranlib=llvm-ranlib-18 -Dobjdump=llvm-objdump-18 -Dreadelf=/recipe/programs/wasireadelf -Dbyteorder=12345678 \
    -Duse64bitint -Dd_nanosleep=define -Dd_perl_lc_all_uses_name_value_pairs=undef -Dd_perl_lc_all_separator=define \
    -Dperl_lc_all_separator='";"' -Dd_perl_lc_all_category_positions_init=define \
    -Dperl_lc_all_category_positions_init='{ 0, 1, 2, 3, 4, 5 }' --prefix=/usr -Dsysroot=/work/root --all-static \
    --disable-mod=re --no-dynaloader -Dccflags="$FLAGS -DNO_ENV_ARRAY_IN_MAIN" -Dldflags="$LINK" -Dlibs="$LIBRARIES" \
    -Dperllibs="$LIBRARIES" -Doptimize=-O2 -Dosname=wasix -Darchname=wasm32-wasix
  # A 64-bit number is %lld to this C library, not %Ld.
  sed -i -E "s/^(sPRI[A-Za-z]+64|[iu]v[a-zA-Z]+format)='\"L([a-zA-Z])\"'\$/\1='\"ll\2\"'/" config.sh
  rm -f config.h
  logged build.log make -j4 perl
  logged rest.log make -j4
  # The Perl half of the extensions linked in: perl-cross puts it in place only
  # for those loaded at run time, and nothing is here.
  for m in cpan/*/Makefile dist/*/Makefile ext/*/Makefile; do
    d=$(dirname "$m")
    rm -f "$d/pm_to_blib"
    make -C "$d" PERL_CORE=1 LIBPERL=libperl.a LINKTYPE=static pm_to_blib subdirs >/tmp/pm.log 2>&1 ||
      logged /tmp/pm.log make -C "$d" PERL_CORE=1 LIBPERL=libperl.a LINKTYPE=static pm_to_blib
  done
  logged inst.log make DESTDIR=/work/inst install
  finish perl perl --asyncify
  rm -rf /out/perl
  mkdir -p /out/perl
  # Some of it is read-only, and what is copied to a Mac's folder has to be
  # writable while it is.
  chmod -R u+w lib /work/inst ext/re
  cp -r --no-preserve=mode lib/. /out/perl/
  rm -f /out/perl/Config*.p[lm]
  cp --no-preserve=mode /work/inst/usr/lib/perl5/*/wasm32-wasix/Config*.p[lm] ext/re/re.pm /out/perl/
  cd /out/perl
  rm -rf unicore/*.txt unicore/mktables* unicore/TestProp*
  find . -depth -type d -name t -exec rm -rf {} +
  find . \( -name '*.t' -o -name '*.pod' -o -name '*.bs' -o -name '*.h' -o -name '*.a' -o -name .packlist \) -delete
}

for name; do
  (build_"$name")
done
