"""What the pad's own commands run: `#!/usr/bin/python3 <here>/run.py` (commands.ts, PYTHON_COMMANDS).

Python is given this file, then the command's own path, then its arguments, so
one file serves every command by the name it was called by. Each tool is
imported rather than run as a script, so that Python keeps it compiled in
`__pycache__` beside it: box.py alone is 360 KB, 90 ms to compile.

`--help` is answered here, for every one that does not answer it itself, from
the docstring of the function it is: a command that waited for stdin, given
--help, was a terminal that had stopped.
"""

import os
import sys

# A tool that is a program of its own: its module, and what goes before its arguments.
PROGRAMS = {
    "sort": ("sort", []),
    "tail": ("tail", []),
    "nano": ("edit", []),
    "edit": ("edit", []),
    "pico": ("edit", []),
    "curl": ("curl", []),
    "wget": ("curl", ["--as-wget"]),
    "go": ("go", ["go"]),
    "gofmt": ("go", ["gofmt"]),
    "clang++": ("cxx", []),
    "g++": ("cxx", []),
    "c++": ("cxx", []),
}
# A command that is a package's module, for one installed without its script.
MODULES = {"flask": "flask", "aws": "awscli", "pip3": "pip"}


# Those that answer --help themselves.
OWN_HELP = {*MODULES, "nano", "edit", "pico", "curl", "wget", "go", "gofmt", "clang++", "g++", "c++"}


def usage(name):
    import importlib
    import inspect

    if name in PROGRAMS:
        return inspect.getdoc(importlib.import_module(PROGRAMS[name][0]).main)
    import more

    if name in more.COMMANDS:
        return inspect.getdoc(more.COMMANDS[name])
    import machine

    if name in machine.COMMANDS:
        return inspect.getdoc(machine.COMMANDS[name])
    import box

    return inspect.getdoc(box.COMMANDS[name])


def main():
    name, rest = os.path.basename(sys.argv[1]), sys.argv[2:]
    # Only as the first word: after that it may be another command's, `timeout 5 git --help`.
    if rest[:1] == ["--help"] and name not in OWN_HELP:
        print(usage(name))
        return
    if name in PROGRAMS or name in MODULES:
        import runpy

        if name in PROGRAMS:
            module, first = PROGRAMS[name]
            sys.argv = [name, *first, *rest]
        else:
            module = MODULES[name]
            sys.argv = [name, *rest]
            import importlib.util

            if importlib.util.find_spec(module) is None:
                package = {"aws": "awscli"}.get(name, name)
                sys.exit(f"{name}: not installed in this pad. pip install {package}")
            # The program's folder first, as `python -m` has it, not this one.
            sys.path[0] = os.getcwd()
        runpy.run_module(module, run_name="__main__", alter_sys=True)
        return
    import more

    if name in more.COMMANDS:
        more.main(name, rest)
    import machine

    if name in machine.COMMANDS:
        more.main(name, rest, machine.COMMANDS)
    import box

    sys.argv = ["box.py", name, *rest]
    box.main()


main()
