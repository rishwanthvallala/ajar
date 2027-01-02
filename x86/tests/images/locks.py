import fcntl, os, sqlite3, time
f = open('/tmp/l', 'w+'); fcntl.lockf(f, fcntl.LOCK_EX); asked, tell = os.pipe()
if not os.fork():
    g = open('/tmp/l', 'r+')
    try: fcntl.lockf(g, fcntl.LOCK_EX | fcntl.LOCK_NB); print('wrong')
    except OSError as e: print('held:', e.errno)
    os.write(tell, b'.')
    fcntl.lockf(g, fcntl.LOCK_EX); print('then mine'); os._exit(0)
os.read(asked, 1); time.sleep(.3); print('let go', flush=True); fcntl.lockf(f, fcntl.LOCK_UN); os.wait()
d = sqlite3.connect('/tmp/d', timeout=20); d.execute('pragma journal_mode=delete'); d.execute('create table t(x)'); d.commit()
for k in range(4):
    if not os.fork():
        c = sqlite3.connect('/tmp/d', timeout=20)
        for i in range(25): c.execute('insert into t values(?)', (i,)); c.commit()
        os._exit(0)
for k in range(4): os.wait()
print(d.execute('select count(*), sum(x) from t').fetchone())
