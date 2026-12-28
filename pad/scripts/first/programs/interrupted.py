import _thread, time, sys
try:
    _thread.interrupt_main()
    time.sleep(1)
except KeyboardInterrupt: print("caught")
for i in range(3):
    sys.stdout.write(f"\r{i}"); sys.stdout.flush(); time.sleep(0.001)
print()
def work():
    try:
        _thread.interrupt_main()
        while True: pass
    finally: print("put away")
work()
