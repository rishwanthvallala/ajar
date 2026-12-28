import csv, glob, io, json, os, pathlib, shutil, sys, tempfile
with open("notes.txt", "w") as f: f.write("one\ntwo\nthree\n"); f.writelines(["four\n"])
with open("notes.txt") as f: print(f.read()); f.seek(0); print(f.readline().strip(), [l.rstrip() for l in f])
with open("notes.txt", "a", encoding="utf-8") as f: print("five é", file=f)
for n, line in enumerate(open("notes.txt", encoding="utf-8"), 1): print(n, line, end="")
with open("d.bin", "wb") as f: f.write(bytes(range(10)))
print(open("d.bin", "rb").read(), os.path.getsize("d.bin"), os.path.exists("nope"), os.path.join("a", "b"), os.path.splitext("x.tar.gz"), os.path.basename("/a/b.c"), os.path.abspath("x"), os.getcwd())
rows = [{"name": "ann", "n": 3}, {"name": "bob, jr", "n": 4}]
with open("t.csv", "w", newline="") as f: w = csv.DictWriter(f, fieldnames=["name", "n"]); w.writeheader(); w.writerows(rows)
with open("t.csv", newline="") as f:
    for r in csv.DictReader(f): print(r["name"], int(r["n"]) * 2)
print(list(csv.reader(io.StringIO('a,"b ""q"" c",d\n1,2,3'))))
data = {"list": [1, 2.5, None, True], "nested": {"é": "ü"}}
with open("t.json", "w") as f: json.dump(data, f, indent=2)
print(open("t.json").read(), json.load(open("t.json")) == data, json.dumps(data, sort_keys=True, ensure_ascii=False), json.loads('[1, "a\\u00e9", {"x": -1.5e3}]'))
try: json.loads("{bad")
except json.JSONDecodeError as e: print(e)
p = pathlib.Path("sub/deep"); p.mkdir(parents=True, exist_ok=True); (p / "a.txt").write_text("hello"); print((p / "a.txt").read_text(), sorted(str(x) for x in pathlib.Path(".").rglob("*.txt")), p.name, p.parent, (p / "a.txt").suffix, (p / "a.txt").stat().st_size, p.exists(), p.is_dir())
print(sorted(os.listdir(".")), sorted(glob.glob("*.txt")), [(d, sorted(f)) for d, _, f in os.walk("sub")])
os.rename("d.bin", "e.bin"); os.remove("e.bin"); shutil.copy("notes.txt", "copy.txt"); shutil.rmtree("sub"); os.makedirs("x/y"); os.rmdir("x/y"); os.rmdir("x")
with tempfile.TemporaryDirectory() as d: print(os.path.isdir(d))
print(os.environ.get("HOME") is not None, sys.argv[0].endswith(".py"), sys.version_info[:2], sys.platform, len(sys.path) > 1)
