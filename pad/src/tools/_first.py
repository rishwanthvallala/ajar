# What python imports before anything else: how compiled modules are saved,
# and then sitecustomize.py, which goes in as `_padsite`.
#
# Python writes a module's `.pyc` under a temporary name and renames it into
# place. Two pythons that start together do that for the same module at the
# same moment: `sort x | tail -1`, the first time in a pad. The runtime
# answers by panicking ("race condition on filesystem detected", in its
# path_rename.rs), and the pipe never ended: in a new browser and a new
# folder, about half the time on 22 December, and more on a busy machine. `pip
# install ... | tail` was the other place it was met. A name of each one's own
# did not help; it is the place that must not be shared. So one python saves
# in a folder at a time, and another that finds it busy does without: the
# module is saved the next time.
#
# This file is read before that is put right, so it is never saved itself:
# PYTHONDONTWRITEBYTECODE is set for it (shell.ts), and taken back here.
import os, sys
import importlib._bootstrap_external as _files

def _saved(path, data):
    try:
        with open(path, "rb") as f:
            return f.read(16) == data[:16]
    except OSError:
        return False

def _write_atomic(path, data, mode=0o666):
    busy = os.path.join(os.path.dirname(path), ".saving")
    try:
        os.mkdir(busy)
    except OSError:
        return
    try:
        if not _saved(path, data):
            _save(path, data, mode)
    finally:
        os.rmdir(busy)

_save = _files._write_atomic
_files._write_atomic = _write_atomic
if os.environ.get("PYTHONDONTWRITEBYTECODE") == "pad":
    sys.dont_write_bytecode = False
import _padsite
