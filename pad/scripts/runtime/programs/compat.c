/* What wasix-libc declares and does not have. */
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

char *getlogin(void)
{
	char *name = getenv("LOGNAME");
	return name ? name : getenv("USER");
}

char *ctermid(char *s)
{
	return s ? strcpy(s, "/dev/tty") : "/dev/tty";
}

/* Until a signal is handled, which ends the sleep. */
int pause(void)
{
	struct timespec day = { 86400, 0 };
	while (nanosleep(&day, 0) == 0);
	errno = EINTR;
	return -1;
}

int mknod(const char *path, mode_t mode, dev_t dev)
{
	errno = EPERM;
	return -1;
}

/* Nobody is in any, but for their own. */
int getgroups(int size, gid_t groups[])
{
	return 0;
}
