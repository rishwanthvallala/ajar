/* Put into perl's pp_sys.c before its select. Perl's sets are rows of bits, and it
 * hands them to select() as they are; this C library's is a list of numbers, so the
 * bits were read as how many there were, and no file was ever waited for. */
static int
select_bits(int n, unsigned char *bits[3], struct timeval *wait)
{
    static fd_set sets[3];
    int i, fd, found, ready = 0;
    if (n > FD_SETSIZE)
        n = FD_SETSIZE;
    for (i = 0; i < 3; i++) {
        FD_ZERO(&sets[i]);
        for (fd = 0; bits[i] && fd < n; fd++)
            if (bits[i][fd / 8] >> (fd % 8) & 1)
                FD_SET(fd, &sets[i]);
    }
    found = select(n, bits[0] ? &sets[0] : NULL, bits[1] ? &sets[1] : NULL, bits[2] ? &sets[2] : NULL, wait);
    if (found < 0)
        return found;
    for (i = 0; i < 3; i++)
        for (fd = 0; bits[i] && fd < n; fd++) {
            if (FD_ISSET(fd, &sets[i]))
                ready++;
            else
                bits[i][fd / 8] &= ~(1 << (fd % 8));
        }
    return ready;
}
#undef PerlSock_select
#define PerlSock_select(n, r, w, e, t) \
    select_bits(n, (unsigned char *[3]){ (unsigned char *)(r), (unsigned char *)(w), (unsigned char *)(e) }, t)

