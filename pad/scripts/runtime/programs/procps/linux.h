/* What procps takes from Linux's C library and wasix-libc has not. */
#pragma once
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <time.h>
/* No page of memory is guarded from another */
#define mprotect(address, length, how) 0
#define SIGRTMIN 34
#define SIGRTMAX 64
static _Thread_local int (*sorting_by)(const void *, const void *, void *);
static _Thread_local void *sorting_with;
static inline int sorting(const void *a, const void *b) { return sorting_by(a, b, sorting_with); }
static inline void qsort_r(void *base, size_t count, size_t size, int (*by)(const void *, const void *, void *), void *with) {
  sorting_by = by;
  sorting_with = with;
  qsort(base, count, size, sorting);
}
/* No program is put before another here */
#define PRIO_PROCESS 0
static inline int setpriority(int which, unsigned who, int to) {
  errno = EPERM;
  return -1;
}
/* CLOCK_BOOTTIME: /proc counts from the sandbox's start, this clock from the page's */
static inline int since_boot(struct timespec *ts) {
  double up;
  FILE *f = fopen("/proc/uptime", "r");
  if (!f) return -1;
  int read = fscanf(f, "%lf", &up);
  fclose(f);
  if (read != 1) return -1;
  ts->tv_sec = up;
  ts->tv_nsec = (up - ts->tv_sec) * 1e9;
  return 0;
}
