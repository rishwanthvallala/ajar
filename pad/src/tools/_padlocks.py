"""multiprocessing's locks, for programs that share no memory.

Python's own are POSIX semaphores in memory two processes share. Each program
here has a memory of its own, so every process had a semaphore to itself: a
Lock kept nobody out, and ProcessPoolExecutor ended with "semaphore or lock
released too many times". A pipe is shared, so this is one: a byte in it for
each time the semaphore can be taken.
"""

import os
import select
import threading
import time

RECURSIVE_MUTEX, SEMAPHORE = 0, 1
# Past this a release is not held to it: nobody counts 32,767 tokens to add one.
COUNTED = 1024


class SemLock:
    SEM_VALUE_MAX = 32767
    name = None

    def __init__(self, kind, value, maxvalue, name=None, unlink=True, ends=None):
        self.kind, self.maxvalue = kind, maxvalue
        self.handle, self.free = ends or os.pipe()
        os.set_blocking(self.handle, False)
        self.count, self.owner = 0, None
        if not ends and value:
            # A Queue of no size asks for two thousand million.
            os.write(self.free, b"." * min(value, self.SEM_VALUE_MAX))

    def __del__(self):
        for end in (self.handle, self.free):
            try:
                os.close(end)
            except (OSError, TypeError):
                pass

    def _is_mine(self):
        return self.count > 0 and self.owner == threading.get_ident()

    def _count(self):
        return self.count

    def acquire(self, block=True, timeout=None):
        if self.kind == RECURSIVE_MUTEX and self._is_mine():
            self.count += 1
            return True
        until = None if timeout is None else time.monotonic() + max(0, timeout)
        while True:
            try:
                taken = os.read(self.handle, 1)
            except BlockingIOError:
                taken = b""
            if taken:
                self.count += 1
                self.owner = threading.get_ident()
                return True
            if not block:
                return False
            left = None if until is None else until - time.monotonic()
            if left is not None and left <= 0:
                return False
            # Another may be quicker to what this wakes for, and then it waits again.
            select.select([self.handle], [], [], left)

    def release(self):
        if self.kind == RECURSIVE_MUTEX:
            if not self._is_mine():
                raise AssertionError("attempt to release recursive lock not owned by thread")
            if self.count > 1:
                self.count -= 1
                return
        elif self.maxvalue <= COUNTED and self._get_value() >= self.maxvalue:
            raise ValueError("semaphore or lock released too many times")
        self.count -= 1
        os.write(self.free, b".")

    def _get_value(self):
        try:
            there = os.read(self.handle, 1 << 16)
        except BlockingIOError:
            return 0
        os.write(self.free, there)
        return len(there)

    def _is_zero(self):
        return self._get_value() == 0

    def __enter__(self):
        return self.acquire()

    def __exit__(self, *exception):
        self.release()

    def _after_fork(self):
        self.count = 0


def use(synchronize):
    """Puts these in the place of the module's own, and has them sent to a new process as a pipe is."""
    from multiprocessing import context, reduction

    class Module:
        pass

    Module.SemLock = SemLock
    synchronize._multiprocessing = Module

    def getstate(self):
        context.assert_spawning(self)
        lock = self._semlock
        return reduction.DupFd(lock.handle), reduction.DupFd(lock.free), lock.kind, lock.maxvalue

    def setstate(self, state):
        taken, free, kind, maxvalue = state
        self._semlock = SemLock(kind, 0, maxvalue, ends=(taken.detach(), free.detach()))
        self._make_methods()
        self._is_fork_ctx = False

    synchronize.SemLock.__getstate__ = getstate
    synchronize.SemLock.__setstate__ = setstate


def unshared(heap):
    """A Value or Array sent to another process says that it would not be the same one there."""
    from multiprocessing.reduction import register

    def refuse(arena):
        raise RuntimeError("a pad's processes share no memory, so a Value or an Array stays in the one that made it. Send what it holds through a Queue or a Pipe, or keep it in a Manager")

    register(heap.Arena, refuse)
