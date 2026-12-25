/* Who is logged in: the one whose pad it is. */
#pragma once
#define USER_PROCESS 7
struct utmp { short ut_type; char ut_name[32]; char ut_line[32]; };
static int utmp_told;
static inline void setutent(void) { utmp_told = 0; }
static inline void endutent(void) {}
static inline struct utmp *getutent(void) {
  static struct utmp you = {USER_PROCESS, "you", "tty1"};
  return utmp_told++ ? 0 : &you;
}
