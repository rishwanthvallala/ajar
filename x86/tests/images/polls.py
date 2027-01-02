# ppoll: time, and a signal that is let in only while it waits
import ctypes, os, signal, select, time
c = ctypes.CDLL(None, use_errno=True); got = []
signal.signal(signal.SIGUSR1, lambda *a: got.append(1)); signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGUSR1])
class F(ctypes.Structure): _fields_ = [("fd", ctypes.c_int), ("e", ctypes.c_short), ("r", ctypes.c_short)]
class T(ctypes.Structure): _fields_ = [("s", ctypes.c_long), ("n", ctypes.c_long)]
r, w = os.pipe(); f = F(r, 1, 0); none = (ctypes.c_char * 128)()
t = time.time(); print(c.ppoll(ctypes.byref(f), 1, ctypes.byref(T(0, 50000000)), None), .04 < time.time() - t < 1)
if not os.fork(): time.sleep(.3); os.kill(os.getppid(), signal.SIGUSR1); time.sleep(.3); os.write(w, b"x"); os._exit(0)
print(c.ppoll(ctypes.byref(f), 1, None, none), ctypes.get_errno()); print(len(got)); print(c.ppoll(ctypes.byref(f), 1, None, None), f.r, signal.SIGUSR1 in signal.pthread_sigmask(signal.SIG_BLOCK, []))
