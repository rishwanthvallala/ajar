import socket, os, threading, select, time, signal, sys
def srv(s, n):
    for _ in range(n):
        c, a = s.accept(); d = b''
        while (x := c.recv(65536)): d += x
        c.sendall(b'%d ' % len(d) + d[-3:]); c.close()
s = socket.create_server(('127.0.0.1', 0)); p = s.getsockname()[1]
t = threading.Thread(target=srv, args=(s, 3)); t.start()
for k in range(3):
    c = socket.create_connection(('localhost', p)); c.sendall(b'a' * (300000 + k) + b'xyz'); c.shutdown(1); print(c.recv(99), c.getpeername() == ('127.0.0.1', p)); c.close()
t.join()
try: socket.create_connection(('127.0.0.1', 9))
except OSError as e: print(e)
try: socket.create_connection(('1.1.1.1', 80))
except OSError as e: print(e)
u = socket.socket(socket.AF_UNIX); u.bind('/tmp/s'); u.listen(); 
if not os.fork():
    c = socket.socket(socket.AF_UNIX); c.connect('/tmp/s'); r, w = os.pipe(); socket.send_fds(c, [b'fd'], [r]); os.write(w, b'through a pipe'); os._exit(0)
c, _ = u.accept(); m, f, _, _ = socket.recv_fds(c, 10, 4); print(m, os.read(f[0], 99)); os.wait()
a = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); a.bind(('127.0.0.1', 5353)); b = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); b.sendto(b'one', ('127.0.0.1', 5353)); b.sendto(b'two!', ('127.0.0.1', 5353)); print(a.recvfrom(2)[0], a.recvfrom(99)[0])
os.mkfifo('/tmp/f')
if not os.fork(): open('/tmp/f', 'w').write('by name'); os._exit(0)
print(open('/tmp/f').read()); os.wait()
import http.server, urllib.request
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self): self.send_response(200); self.end_headers(); self.wfile.write(b'hello ' + self.path.encode())
    def log_message(self, *a): pass
h = http.server.ThreadingHTTPServer(('', 8000), H); threading.Thread(target=h.serve_forever, daemon=True).start()
print(urllib.request.urlopen('http://localhost:8000/there').read()); h.shutdown()
n = []; signal.signal(signal.SIGALRM, lambda *a: n.append(1)); signal.setitimer(signal.ITIMER_REAL, .02, .02); time.sleep(.3) if False else [signal.pause() for _ in range(5)]; signal.setitimer(signal.ITIMER_REAL, 0); print('ticks', len(n) >= 5)
