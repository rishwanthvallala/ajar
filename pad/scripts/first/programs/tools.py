import argparse, ast, atexit, code, configparser, dis, gc, getpass, inspect, io, keyword, logging, os, pickle, queue, signal, sys, tokenize, unittest, weakref, zipfile, gzip, graphlib, doctest, contextlib, sched, xml.etree.ElementTree as ET
logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s"); logging.info("started %d", 1); logging.getLogger("x").warning("careful"); logging.debug("unseen")
try: 1 / 0
except ZeroDivisionError: logging.exception("failed")
ap = argparse.ArgumentParser(description="d"); ap.add_argument("file", nargs="?", default="x"); ap.add_argument("-n", "--num", type=int, default=1); ap.add_argument("-v", action="store_true"); print(ap.parse_args(["a", "-n", "3"])); print(ap.format_help())
class T(unittest.TestCase):
    def setUp(self): self.x = 1
    def test_one(self): self.assertEqual(self.x, 1); self.assertIn(1, [1]); self.assertTrue(True)
    def test_two(self): self.assertEqual(1, 2)
    def test_three(self):
        with self.assertRaises(ValueError): int("x")
unittest.TextTestRunner(stream=io.StringIO(), verbosity=2).run(unittest.TestLoader().loadTestsFromTestCase(T))
print(pickle.loads(pickle.dumps({"a": [1, (2, 3)], "b": {4}})), ast.literal_eval("[1, {'a': (2,)}]"), ast.dump(ast.parse("x = 1")), inspect.signature(T.test_one), inspect.getsource(T.setUp), keyword.iskeyword("if"))
dis.dis(lambda x: x + 1, file=io.StringIO())
r = ET.fromstring("<a><b c='1'>t</b></a>"); print(r.find("b").text, r.find("b").attrib, ET.tostring(r))
with zipfile.ZipFile("z.zip", "w") as z: z.writestr("a.txt", "hi" * 100)
print(zipfile.ZipFile("z.zip").namelist(), zipfile.ZipFile("z.zip").read("a.txt")[:4]); 
with gzip.open("g.gz", "wt") as g: g.write("gz")
print(gzip.open("g.gz", "rt").read())
c = configparser.ConfigParser(); c.read_string("[s]\na=1\n"); print(c["s"]["a"]); q = queue.Queue(); q.put(1); print(q.get(), gc.collect() >= 0, weakref.ref(T)() is T, sys.getsizeof([]) > 0, sys.getrecursionlimit(), os.name)
out = io.StringIO()
with contextlib.redirect_stdout(out): print("caught")
print(out.getvalue(), exec("y = 5") or eval("2 * 3"), compile("1", "x", "eval").co_name, globals()["__name__"], __file__ != "")
atexit.register(print, "bye")
def gen():
    try:
        while True: got = yield; print("got", got)
    finally: print("closed")
g = gen(); next(g); g.send(1); g.close()
try: signal.signal(signal.SIGTERM, lambda *a: None)
except ValueError: pass
