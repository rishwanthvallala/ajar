# Memory that processes have in common: by fork, by a name, by a number
import ctypes, mmap, multiprocessing as mp, os, struct, subprocess, sys
from multiprocessing import shared_memory

m = mmap.mmap(-1, 8192)
m[:5] = b"first"
if os.fork() == 0:
    m[100:104] = m[1:5][::-1]
    os._exit(0)
os.wait()
print(m[:5], m[100:104])

def add(v, lock, n):
    for _ in range(n):
        with lock: v.value += 1

def double(x): return x * 2

mp.set_start_method("fork")
v, lock = mp.Value("q", 0, lock=False), mp.Lock()
ps = [mp.Process(target=add, args=(v, lock, 2000)) for _ in range(3)]
for p in ps: p.start()
for p in ps: p.join()
print(v.value)
with mp.Pool(2) as pool: print(sum(pool.map(double, range(1000))))

s = shared_memory.SharedMemory(create=True, size=100000)
s.buf[99990:99995] = b"there"
print(subprocess.run([sys.executable, "-c", f"""
from multiprocessing import shared_memory, resource_tracker
resource_tracker.register = lambda *a: None
s = shared_memory.SharedMemory({s.name!r}); print(bytes(s.buf[99990:99995])); s.buf[0] = 7; s.close()"""], capture_output=True, text=True).stdout.strip(), s.buf[0])
s.close(); s.unlink()

# How x87 rounds goes with a child
c = ctypes.CDLL(None); c.fesetround(0x400)
if os.fork() == 0: os._exit(c.fegetround() >> 8)
print(os.waitstatus_to_exitcode(os.wait()[1])); c.fesetround(0)

# System V's, and a program that had it for itself until another came
c = ctypes.CDLL(None, use_errno=True); c.shmat.restype = ctypes.c_void_p; c.shmat.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
code = """
import ctypes, sys, time
c = ctypes.CDLL(None); c.shmat.restype = ctypes.c_void_p; c.shmat.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
p = ctypes.cast(c.shmat(c.shmget(77, 4096, 0o1666), None, 0), ctypes.POINTER(ctypes.c_int))
p[0] += 1
if sys.argv[1] == "1":
    print("up", flush=True)
    while p[1] != 5: %s
print(p[0], p[1]); p[1] = 5
"""
for wait in ("time.sleep(.01)", "pass", "sys.stdin.read(1)"):
    a = subprocess.Popen([sys.executable, "-c", code % wait, "1"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True); a.stdout.readline()
    b = subprocess.run([sys.executable, "-c", code % wait, "2"], capture_output=True, text=True)
    if "read" in wait: a.stdin.write("x"); a.stdin.flush()
    print(b.stdout.split(), a.stdout.read().split(), a.wait())
    i = c.shmget(77, 4096, 0o666); print(c.shmctl(i, 0, None), c.shmget(77, 4096, 0o666))
