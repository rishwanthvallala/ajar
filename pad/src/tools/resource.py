"""Python's `resource`, which this python is built without.

What a program has used is read from /proc and the clocks. No limit is kept
here, so each is said to be none, and setting one does nothing.
"""

import collections
import time

RLIM_INFINITY = -1
RUSAGE_SELF, RUSAGE_CHILDREN = 0, -1
RLIMIT_CPU, RLIMIT_FSIZE, RLIMIT_DATA, RLIMIT_STACK, RLIMIT_CORE, RLIMIT_RSS, RLIMIT_NPROC, RLIMIT_NOFILE, RLIMIT_MEMLOCK, RLIMIT_AS = range(10)
error = OSError

struct_rusage = collections.namedtuple("struct_rusage", "ru_utime ru_stime ru_maxrss ru_ixrss ru_idrss ru_isrss ru_minflt ru_majflt ru_nswap ru_inblock ru_oublock ru_msgsnd ru_msgrcv ru_nsignals ru_nvcsw ru_nivcsw")


def _stat():
    with open("/proc/self/stat") as f:
        return f.read().rpartition(")")[2].split()


def getrusage(who):
    if who not in (RUSAGE_SELF, RUSAGE_CHILDREN):
        raise ValueError("invalid who parameter")
    stat = _stat()
    if who == RUSAGE_SELF:
        return struct_rusage(time.process_time(), 0.0, int(stat[20]) // 1024, *[0] * 13)
    return struct_rusage(int(stat[13]) / 100, 0.0, *[0] * 14)


def getpagesize():
    return 65536


def getrlimit(which):
    return (RLIM_INFINITY, RLIM_INFINITY)


def setrlimit(which, limits):
    soft, hard = limits
