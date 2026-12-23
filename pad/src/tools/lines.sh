# Read in a subshell, by the functions commands.ts puts in the terminal's shell
# and in every bash script it starts, for an argument with a line break in it.
#
# The runtime hands a program its arguments as lines, so such an argument
# arrives as two: `awk '{` was the program of an awk script laid out over
# several lines, and a `curl -d` of a JSON body the same (22 December). Nothing
# downstream can tell, so it is put right before the program starts, for the
# commands that are given such things. Each has its own way to be given a text
# that is not an argument: a program from a file, jq's --rawfile, bash's `set`,
# and for what Python runs a file of all its arguments, which sitecustomize.py
# puts back (PAD_ARGS).
#
# What has no such way is refused. Until 23 December the first argument with a
# line break was taken for the program wherever it stood, and the others had a
# space for each: `bash s.sh "$message"` gave the script the name of a file,
# and `jq --arg` the option after it, and both ended well.

{ set +eux; } 2>/dev/null    # a script's own are not for what is here

__pad_refuse() {
  echo "$1: an argument here has a line break in it, which cannot be handed over in this shell; it was not run. Put the text in a file, or give it on stdin" >&2
  return 126
}

# `__pad_file TEXT [FORMAT]`: $file, a new file with it in, for __pad_lines to remove.
__pad_file() {
  file=$at.$((++files))
  printf "${2:-%s\n}" "$1" > "$file"
}

# `__pad_lines NAME ARGUMENT...`: run it, whatever its arguments have in them.
__pad_lines() {
  local at=/tmp/.pad/program.${BASHPID:-$$}.$RANDOM files=0 status=0 file a
  local -a args=()
  for a in "$@" ""; do [[ $a != *$'\n'* ]] || break; done
  [[ $a ]] || { command "$@"; return; }     # with IFS a line break, "$*" always has one
  case $1 in
    bash|sh) __pad_shell "$@" ;;
    env|sudo) __pad_before "$@"; return ;;
    python|python3|curl|wget|aws|find|xargs|sqlite3|envsubst|watch|timeout) __pad_python "$@"; return ;;
    cut|expr|go|java) args=("${@:2}") ;;    # no other way in
    *) "__pad_$1" "${@:2}" ;;
  esac
  for a in "${args[@]}"; do
    [[ $a != *$'\n'* ]] || (( status )) || { __pad_refuse "$1"; status=$?; }
  done
  (( status )) || { command "$1" "${args[@]}"; status=$?; }
  (( files )) && /usr/bin/rm -f "$at".*
  return $status
}

# A script of several lines, or one given arguments that have: `set` gives them.
__pad_shell() {
  local name=$1 zero words a code= other=; shift
  while (( $# )); do
    a=$1
    case $a in
      -|--) shift; break ;;
      --rcfile|--init-file) args+=("$a" "$2"); shift; shift ;;
      --*) args+=("$a"); shift ;;
      [-+]*)
        args+=("$a"); shift
        [[ $a == -*c* ]] && code=1
        [[ $a == -*[sn]* ]] && other=1      # from stdin, or only read
        a=${a//[!oO]/}                      # each has a word after it
        while [[ $a ]]; do args+=("$1"); shift; a=${a#?}; done ;;
      *) break ;;
    esac
  done
  if [[ $code && ! $other ]]; then
    a=$1 zero=${2-$name}
    shift
  else
    zero=$1
    [[ $zero == */* ]] || zero=./$zero
    [[ ! $other ]] || { args+=("$@"); return; }
    [[ -f $zero ]] || { args+=("$zero"); return; }
    printf -v a 'source %q' "$zero"
    args+=(-c)
  fi
  shift
  printf -v words ' %q' "$@"
  (( $# )) || words=
  __pad_file "set --$words; $a"             # on one line: an error says which
  args+=("source $file" "$zero")
}

# `sudo X=1 bash -c '…'`: what comes after, here, where its own function is.
__pad_before() {
  local name=$1; shift
  while [[ $1 == -* ]]; do
    [[ $name == sudo ]] || { __pad_refuse "$name"; return; }
    case $1 in --) shift; break ;; -[ugpCDRrTtU]) shift; shift ;; *) shift ;; esac
  done
  while [[ $1 == [A-Za-z_]*=* && $1 != *$'\n'* ]]; do export "$1"; shift; done
  __pad_hand "$@"
}

# `__pad_hand COMMAND ARGUMENT...`: whatever the command, by a name or a path.
__pad_hand() {
  local name=${1##*/}; shift
  [[ $name == python3.* ]] && name=python3
  if [[ "$*" != *$'\n'* || $(type -t "$name") =~ function|builtin ]]; then
    "$name" "$@"
  else
    __pad_refuse "${name%%[=$'\n']*}"
  fi
}

# Those whose program is their first word, unless -e or -f gave one.
__pad_sed() { __pad_scripted '^-([nErsuz]*)e(.*)$' '^-([nErsuz]*[lf]|-file|-line-length)$' --expression "$@"; }
__pad_grep() { __pad_scripted '^-([^ABCmdDfe-]*)e(.*)$' '^-([^ABCmdDfe-]*[ABCmdDf]|-(file|include|exclude|exclude-dir|max-count|context|after-context|before-context|label))$' --regexp "$@"; }
__pad_egrep() { __pad_grep "$@"; }
__pad_fgrep() { __pad_grep "$@"; }
__pad_scripted() {
  local script=$1 valued=$2 long=$3 a given= only=; shift 3
  while (( $# )); do
    a=$1; shift
    if [[ ! $only && $a == -- ]]; then
      only=1 args+=(--)
    elif [[ ! $only && $a == "$long"=* ]]; then
      given=1; __pad_file "${a#*=}"; args+=(-f "$file")
    elif [[ ! $only && $a == "$long" ]]; then
      given=1; __pad_file "$1"; shift; args+=(-f "$file")
    elif [[ ! $only && $a =~ $script ]]; then
      given=1
      [[ ${BASH_REMATCH[1]} ]] && args+=("-${BASH_REMATCH[1]}")
      if [[ ${BASH_REMATCH[2]} ]]; then __pad_file "${BASH_REMATCH[2]}"; else __pad_file "$1"; shift; fi
      args+=(-f "$file")
    elif [[ ! $only && $a =~ $valued ]]; then
      [[ $a == *f || $a == --file ]] && given=1
      args+=("$a" "$1"); shift
    elif [[ ! $only && $a == -?* ]]; then
      [[ $a == --file=* || $a == -f* || $a == -[!-i]*f* ]] && given=1
      args+=("$a")
    elif [[ $given ]]; then
      args+=("$a")
    else
      given=1; __pad_file "$a"
      [[ $only ]] && unset 'args[${#args[@]}-1]'    # after the --, it would be a file to read
      args+=(-f "$file" ${only:+--})
    fi
  done
}

# A value awk is given has its escapes read, so \n is one way to write it.
__pad_escaped() { [[ $1 == *\\$'\n'* ]] && args+=("$1") || args+=("${1//$'\n'/\\n}"); }
__pad_awk() {
  local a given= only=
  while (( $# )); do
    a=$1; shift
    case $a in
      --) only=1 args+=(--); break ;;
      -v|-F) args+=("$a"); __pad_escaped "$1"; shift ;;
      -f) given=1 args+=("$a" "$1"); shift ;;
      -f*) given=1 args+=("$a") ;;
      -?*) __pad_escaped "$a" ;;
      *) set -- "$a" "$@"; break ;;
    esac
  done
  if [[ ! $given ]] && (( $# )); then
    __pad_file "$1"; shift
    [[ $only ]] && unset 'args[${#args[@]}-1]'
    args+=(-f "$file" --)
  fi
  for a; do
    [[ $a == [A-Za-z_]*=* ]] && __pad_escaped "$a" || args+=("$a")
  done
}

# As are tr's and paste's.
__pad_tr() { local a; for a; do __pad_escaped "$a"; done; }
__pad_paste() { __pad_tr "$@"; }

__pad_jq() {
  local a given= only=
  while (( $# )); do
    a=$1; shift
    if [[ $only || $a != -?* ]]; then
      if [[ $given ]]; then args+=("$a"); else given=1; __pad_file "$a"; args+=(-f "$file"); fi
      continue
    fi
    args+=("$a")
    case $a in
      --) only=1 ;;
      --arg|--argjson)
        args+=("$1")
        if [[ $2 != *$'\n'* ]]; then
          args+=("$2")
        elif [[ $a == --arg ]]; then
          __pad_file "$2" %s
          args[${#args[@]}-2]=--rawfile
          args+=("$file")
        else
          __pad_file "$2"
          a=$(command jq -c . "$file") || status=2
          args+=("$a")
        fi
        shift; shift ;;
      --slurpfile|--rawfile|--argfile) args+=("$1" "$2"); shift; shift ;;
      --indent|-L|--library-path) args+=("$1"); shift ;;
      --from-file|-[!-]*f*|-f) given=1 args+=("$1"); shift ;;
    esac
  done
}

# Its arguments from the end of the line back, read from a file before anything else.
__pad_node() {
  local a list
  while (( $# )); do
    a=$1; shift
    case $a in
      -e|-p|-pe|--eval|--print)
        args+=("$a")
        if [[ $1 == *$'\n'* ]]; then
          __pad_file "$1"
          args+=("eval(require('fs').readFileSync('$file','utf8'))")
        else
          args+=("$1")
        fi
        shift ;;
      -r|--require|--import|-C|--conditions|--input-type|--env-file) args+=("$a" "$1"); shift ;;
      -) set -- /dev/stdin "$@"; break ;;
      --) args+=(--); break ;;
      -*) args+=("$a") ;;
      *) set -- "$a" "$@"; break ;;
    esac
  done
  [[ "$*" == *$'\n'* ]] || { args+=("$@"); return; }
  __pad_file
  printf '%s\0' "$@" > "$file"; list=$file
  __pad_file "const file = '$list';
const its = require('fs').readFileSync(file, 'utf8').split('\\0').slice(0, -1);
process.argv.splice(process.argv.length - its.length, its.length, ...its);
process.execArgv.splice(process.execArgv.indexOf('-r'), 2);"
  args=(-r "$file" "${args[@]}" "${@//$'\n'/ }")
}

__pad_php() {
  local a code= script= put list
  while (( $# )); do
    a=$1; shift
    case $a in
      -r) code=$1; args+=(-r "$1"); shift; break ;;
      -f) script=1; args+=(-f "$1"); shift; break ;;
      -[cdztSBRFE]) args+=("$a" "$1"); shift ;;
      -*) args+=("$a") ;;
      *) script=1; args+=("$a"); break ;;
    esac
  done
  if [[ $code == *$'\n'* ]]; then
    __pad_file "$code"
    code="eval(file_get_contents('$file'));"
  fi
  if [[ "$*" == *$'\n'* && ( $code || $script ) ]]; then
    [[ $1 == -- ]] && shift
    __pad_file
    printf '%s\0' "$@" > "$file"; list=$file; set --
    put="\$argv=\$_SERVER['argv']=array_merge([\$argv[0]],array_slice(explode(chr(0),file_get_contents('$list')),0,-1));\$argc=\$_SERVER['argc']=count(\$argv);"
    if [[ $code ]]; then
      code=$put$code
    else
      __pad_file "<?php $put"
      args=(-d "auto_prepend_file=$file" "${args[@]}")
    fi
  fi
  [[ $code ]] && args[${#args[@]}-1]=$code
  args+=("$@")
}

__pad_python() {
  local name=$1 a file=/tmp/.pad/args.${BASHPID:-$$}.$RANDOM; shift
  if [[ $name == python* ]]; then
    for a; do    # -I, -E and -S leave out what would put them back
      [[ $a == -[!-]* ]] || break
      [[ ${a%%[cmWX]*} != *[IES]* ]] || { __pad_refuse "$name"; return; }
      [[ $a != *[cm]* ]] || break
    done
  fi
  printf '%s\0' "$@" > "$file"
  PAD_ARGS=$file command "$name" "${@//$'\n'/ }"
}
