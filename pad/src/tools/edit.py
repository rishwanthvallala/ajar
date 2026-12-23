"""A small full-screen editor, because no editor is published for this runtime.

`nano` and `vim` exist only inside packages the SDK cannot install, and
`curses` imports here but `initscr()` fails — there is no terminfo database. So
this is written straight against ANSI escapes, which is how `kilo` and every
other small editor is built.

The primitives were checked before a line of this was written:

    shutil.get_terminal_size()  -> 80x24   the pty reports a real size
    sys.stdin.isatty()          -> True
    tty.setraw()                -> works
    sys.stdin.read(1)           -> returns one byte, unbuffered
    ANSI cursor escapes         -> reach the terminal

## One constraint worth knowing

**ctrl-c is only a key here.** While a program has the whole screen the page
passes it through rather than stopping anything — see `console.ts` — and
nothing in here is bound to it. ctrl-x is the way out, which is nano's key
anyway; the page's Stop button is the way out of anything.

Keys follow nano, because `nano` is what people type, and so does what is
written: a run of ^K is one thing to paste, ^X asks and takes only y, n or ^C
for an answer, ^O and `y` ask for the name with the present one in it, and a
file of CRLFs stays one. What is not implemented is absent rather than
approximated: there is no syntax highlighting, no undo, no multiple buffers,
and no line wrapping.
"""

import os
import re
import sys
import termios
import tty
import unicodedata

ESC = "\x1b"


class Screen:
    """Raw mode and the alternate buffer, restored no matter how we leave."""

    def __init__(self):
        self.fd = sys.stdin.fileno()
        self.saved = None

    def __enter__(self):
        try:
            self.saved = termios.tcgetattr(self.fd)
            tty.setraw(self.fd)
        except (termios.error, OSError):
            self.saved = None
        # Alternate buffer, so whatever was on screen comes back on exit.
        sys.stdout.write(f"{ESC}[?1049h{ESC}[2J")
        sys.stdout.flush()
        return self

    def __exit__(self, *_):
        sys.stdout.write(f"{ESC}[?1049l")
        sys.stdout.flush()
        if self.saved is not None:
            try:
                termios.tcsetattr(self.fd, termios.TCSADRAIN, self.saved)
            except (termios.error, OSError):
                pass
        return False

    @staticmethod
    def size():
        try:
            columns, rows = os.get_terminal_size()
            return max(rows, 4), max(columns, 20)
        except OSError:
            return 24, 80


def read_key():
    """One keypress, with escape sequences folded into names.

    Arrow keys arrive as three bytes in one write, so reading them one at a
    time is safe — they are already in the pipe. A lone Escape would block
    waiting for the rest, which is why nothing here is bound to it.
    """
    ch = sys.stdin.read(1)
    # End of input: the terminal has gone. Read as "no key", it was a loop
    # that repainted the screen as fast as it could, forever, over whatever
    # came after — which is what the page's Stop left behind.
    if ch == "":
        raise EOFError
    if ch != ESC:
        return ch
    a = sys.stdin.read(1)
    if a == "O":
        return NAMED.get(sys.stdin.read(1), "")
    if a != "[":
        return ""                       # alt and a letter, none of which is bound here
    # To its last byte, whatever it is: `1;5C` left the C to be typed into the
    # file, and `1;5` waited for a ~ and took what was typed until one came.
    sequence = ""
    while not sequence or not "@" <= sequence[-1] <= "~":
        more = sys.stdin.read(1)
        if more == "":
            raise EOFError
        sequence += more
    first, _, modifier = sequence[:-1].partition(";")
    name = NUMBERED.get(first, "") if sequence[-1] == "~" else NAMED.get(sequence[-1], "")
    return f"word-{name}" if modifier in ("3", "5") and name in ("left", "right") else name


NAMED = {"A": "up", "B": "down", "C": "right", "D": "left", "H": "home", "F": "end"}
NUMBERED = {"1": "home", "3": "delete", "4": "end", "5": "pgup", "6": "pgdn", "7": "home", "8": "end"}


def shown(text):
    """What a line looks like, a string for each character of it: a tab to the next eighth column, ^M for a CR."""
    out, column = [], 0
    for ch in text:
        if ch == "\t":
            piece, wide = " " * (8 - column % 8), 8 - column % 8
        elif ch < " " or ch == "\x7f":
            piece, wide = "^" + chr(ord(ch) ^ 64), 2
        elif "\ud800" <= ch <= "\udfff":
            piece, wide = "\ufffd", 1
        else:
            piece, wide = ch, 0 if unicodedata.combining(ch) else 2 if unicodedata.east_asian_width(ch) in "WF" else 1
        out.append((piece, wide))
        column += wide
    return out


def wide(text):
    return sum(columns for _, columns in shown(text))


class Editor:
    def __init__(self, path):
        self.path = path
        self.lines = [""]
        self.row = self.col = 0
        self.top = 0
        self.dirty = False
        self.message = ""
        self.cut = []
        self.cutting = False            # whether the last key was ^K, so that this one adds to it
        self.end = "\n"
        if path and os.path.exists(path):
            with open(path, "r", encoding="utf-8", errors="surrogateescape", newline="") as f:
                text = f.read()
            # Only a file that is CRLF throughout: in any other a CR is a
            # character like the rest, and stays where it is.
            if "\r\n" in text and text.count("\n") == text.count("\r\n"):
                self.end = "\r\n"
            # The last line is the one after the last newline, as in nano: an
            # empty file has the one empty line, and is written back empty.
            self.lines = text.split(self.end)
            self.finish()

    def finish(self):
        """A line there is always ends: one more, empty, after a last one with something on it."""
        if self.lines[-1]:
            self.lines.append("")

    # ------------------------------------------------------------ drawing
    def draw(self, rows, columns):
        body = rows - 3
        if self.row < self.top:
            self.top = self.row
        if self.row >= self.top + body:
            self.top = self.row - body + 1

        out = [f"{ESC}[H{ESC}[2J"]
        name = self.path or "New Buffer"
        head = f"  edit   {name}{'  Modified' if self.dirty else ''}"
        out.append(f"{ESC}[7m{head[:columns].ljust(columns)}{ESC}[0m\r\n")

        # A line longer than the screen moves sideways under the cursor, and only that line.
        at = wide(self.lines[self.row][: self.col])
        across = 0 if at < columns - 1 else at - 6 - (at - 6) % (columns - 8)
        for index in range(body):
            line_no = self.top + index
            text = "~" if line_no >= len(self.lines) else self.window(self.lines[line_no], across if line_no == self.row else 0, columns)
            out.append(text + "\r\n")

        status = self.message or f"line {self.row + 1}/{len(self.lines)}  col {self.col + 1}"
        out.append(f"{ESC}[7m{status[:columns].ljust(columns)}{ESC}[0m\r\n")
        keys = "^O Save   ^X Exit   ^K Cut   ^U Paste   ^W Search   ^G Help"
        out.append(keys[:columns])

        screen_row = self.row - self.top + 2
        out.append(f"{ESC}[{screen_row};{at - across + 1}H")
        sys.stdout.write("".join(out))
        sys.stdout.flush()

    @staticmethod
    def window(line, start, columns):
        """The part of a line that is on the screen, with < and > where there is more."""
        out, column = "", 0
        for piece, width in shown(line):
            if column >= start + columns - 1 and column + width > start + columns - (0 if column + width == wide(line) else 1):
                return out + ">"
            if column >= start:
                out += piece
            elif column + width > start:
                out += " " * (column + width - start)
            column += width
        return "<" + out[1:] if start else out

    def ask(self, question, rows, columns):
        """y or n, by one key. ^C is neither, and any other key asks again."""
        while True:
            sys.stdout.write(f"{ESC}[{rows};1H{ESC}[7m{question[:columns].ljust(columns)}{ESC}[0m")
            sys.stdout.flush()
            key = read_key()
            if key in ("\x03", "\x07"):
                return None
            if key.lower() in ("y", "n"):
                return key.lower() == "y"

    def prompt(self, question, rows, columns, answer=""):
        while True:
            sys.stdout.write(f"{ESC}[{rows};1H{ESC}[7m{(question + answer)[:columns].ljust(columns)}{ESC}[0m")
            sys.stdout.flush()
            key = read_key()
            if key in ("\r", "\n"):
                return answer
            if key in ("\x03", "\x07"):          # ^G cancels, like nano
                return None
            if key in ("\x7f", "\b"):
                answer = answer[:-1]
            elif len(key) == 1 and key >= " ":
                answer += key

    # ------------------------------------------------------------- actions
    def save(self, rows, columns):
        """Whether it is saved, under the name that is asked for, which is the one it has unless changed."""
        path = self.prompt("File name to write: ", rows, columns, self.path or "")
        if path and path != self.path and os.path.exists(path) and not self.ask(f'"{path}" is there already. Write over it? (y/n) ', rows, columns):
            path = None
        if not path:
            self.message = "Cancelled"
            return False
        self.finish()
        try:
            with open(path, "w", encoding="utf-8", errors="surrogateescape", newline="") as f:
                f.write(self.end.join(self.lines))
        except OSError as e:
            self.message = f"Could not write {path}: {e.strerror}"
            return False
        self.path = path
        self.dirty = False
        count = len(self.lines) - 1
        self.message = f"Wrote {count} line{'' if count == 1 else 's'}"
        return True

    def search(self, rows, columns):
        needle = self.prompt("Search: ", rows, columns)
        if not needle:
            return
        for offset in range(len(self.lines) + 1):
            at = (self.row + offset) % len(self.lines)
            found = self.lines[at].find(needle, 0 if offset else self.col + 1)    # the rest of this line first
            if found >= 0:
                self.row, self.col = at, found
                self.message = ""
                return
        self.message = f'"{needle}" not found'

    def help(self):
        self.message = "^O write  ^X quit  ^K cut line  ^U paste  ^W search  arrows move  ^G this"

    def insert(self, ch):
        line = self.lines[self.row]
        self.lines[self.row] = line[: self.col] + ch + line[self.col :]
        self.col += len(ch)
        self.dirty = True

    def newline(self):
        line = self.lines[self.row]
        self.lines[self.row : self.row + 1] = [line[: self.col], line[self.col :]]
        self.row += 1
        self.col = 0
        self.dirty = True

    def backspace(self):
        if self.col:
            line = self.lines[self.row]
            self.lines[self.row] = line[: self.col - 1] + line[self.col :]
            self.col -= 1
            self.dirty = True
        elif self.row:
            joined = len(self.lines[self.row - 1])
            self.lines[self.row - 1] += self.lines.pop(self.row)
            self.row -= 1
            self.col = joined
            self.dirty = True

    def delete(self):
        line = self.lines[self.row]
        if self.col < len(line):
            self.lines[self.row] = line[: self.col] + line[self.col + 1 :]
            self.dirty = True
        elif self.row + 1 < len(self.lines):
            self.lines[self.row] += self.lines.pop(self.row + 1)
            self.dirty = True

    def cut_line(self):
        """^K: the line, with those the ^Ks just before it took."""
        self.cut = self.cut if self.cutting else []
        if self.row + 1 < len(self.lines):
            self.cut.append(self.lines.pop(self.row))
            self.col = 0
            self.dirty = True

    def paste(self):
        """^U: what was cut, where the cursor is."""
        if not self.cut:
            self.message = "Nothing has been cut"
            return
        line = self.lines[self.row]
        self.lines[self.row : self.row + 1] = [line[: self.col] + self.cut[0], *self.cut[1:], line[self.col :]]
        self.row += len(self.cut)
        self.col = 0
        self.dirty = True

    def word(self, forward):
        """To the start of the next word, or of this one or the one before."""
        while True:
            line = self.lines[self.row]
            starts = [m.start() for m in re.finditer(r"\w+", line)]
            found = [at for at in starts if (at > self.col if forward else at < self.col)]
            if found:
                self.col = found[0] if forward else found[-1]
                return
            if not 0 <= self.row + (1 if forward else -1) < len(self.lines):
                self.col = len(line) if forward else 0
                return
            self.row += 1 if forward else -1
            self.col = -1 if forward else len(self.lines[self.row]) + 1

    def move(self, key, body):
        if key == "up" and self.row:
            self.row -= 1
        elif key == "down" and self.row + 1 < len(self.lines):
            self.row += 1
        elif key == "left":
            if self.col:
                self.col -= 1
            elif self.row:
                self.row -= 1
                self.col = len(self.lines[self.row])
        elif key == "right":
            if self.col < len(self.lines[self.row]):
                self.col += 1
            elif self.row + 1 < len(self.lines):
                self.row += 1
                self.col = 0
        elif key == "home":
            self.col = 0
        elif key == "end":
            self.col = len(self.lines[self.row])
        elif key == "pgup":
            self.row = max(0, self.row - body)
        elif key == "pgdn":
            self.row = min(len(self.lines) - 1, self.row + body)
        self.col = min(self.col, len(self.lines[self.row]))

    # ---------------------------------------------------------------- loop
    def run(self):
        with Screen():
            while True:
                rows, columns = Screen.size()
                self.draw(rows, columns)
                key = read_key()
                self.message = ""
                body = rows - 3
                self.cutting, cut = False, self.cutting

                if key == "\x18":                                   # ^X
                    if self.dirty:
                        # Only n leaves without saving. Enter did, and any slip.
                        answer = self.ask("Save modified buffer? (y/n, ^C to go on) ", rows, columns)
                        if answer is None or (answer and not self.save(rows, columns)):
                            continue
                    return 0
                if key == "\x0f":                                   # ^O
                    self.save(rows, columns)
                elif key == "\x17":                                 # ^W
                    self.search(rows, columns)
                elif key == "\x07":                                 # ^G
                    self.help()
                elif key == "\x0b":                                 # ^K
                    self.cutting = cut
                    self.cut_line()
                    self.cutting = True
                elif key == "\x15":                                 # ^U
                    self.paste()
                elif key in ("word-left", "word-right"):
                    self.word(key == "word-right")
                elif key in ("up", "down", "left", "right", "home", "end", "pgup", "pgdn"):
                    self.move(key, body)
                elif key in ("\r", "\n"):
                    self.newline()
                elif key in ("\x7f", "\b"):
                    self.backspace()
                elif key == "delete":
                    self.delete()
                elif len(key) == 1 and (key >= " " or key == "\t"):
                    self.insert(key)


def main(argv):
    paths, at, words = [], None, list(argv)
    while words:
        word = words.pop(0)
        if word == "--":
            paths += words
            break
        if word in ("-h", "--help"):
            print("usage: nano [+LINE[,COLUMN]] [file]\n  ^O write   ^X quit   ^K cut   ^U paste   ^W search")
            return 0
        if re.fullmatch(r"\+\d+(,\d+)?", word):
            at = [int(n) for n in word[1:].split(",")]
        elif word.startswith("-") and word.strip("-wlcmxS"):
            # What those say of how it looks is nothing to do here; the rest changes what is written.
            sys.stderr.write(f"edit: unsupported option '{word}'\n")
            return 2
        elif not word.startswith("-"):
            paths.append(word)
    if len(paths) > 1:
        sys.stderr.write("edit: one file at a time\n")
        return 2
    if paths and os.path.isdir(paths[0]):
        sys.stderr.write(f"edit: {paths[0]} is a directory\n")
        return 1
    if not sys.stdin.isatty():
        sys.stderr.write("edit: needs a terminal\n")
        return 2
    try:
        editor = Editor(paths[0] if paths else None)
    except OSError as e:
        sys.stderr.write(f"edit: {paths[0]}: {e.strerror}\n")
        return 1
    if at:
        editor.row = min(max(at[0], 1), len(editor.lines)) - 1
        editor.col = min(max(at[1] - 1, 0), len(editor.lines[editor.row])) if len(at) > 1 else 0
    try:
        return editor.run()
    except EOFError:
        # The terminal went away; there is nobody left to ask about saving.
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
