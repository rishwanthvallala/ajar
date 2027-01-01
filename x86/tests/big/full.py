# The whole screen: a box as large as it, what is pressed, and its size again when that changes
import curses
def main(s):
    curses.curs_set(0); k = ''
    while True:
        h, w = s.getmaxyx(); s.erase(); s.border(); s.addstr(1, 2, f'size {h}x{w} key {k}'); s.refresh()
        k = s.getkey()
        if k == 'q': return
curses.wrapper(main); print('left')
