"""Imported by every python the pad starts, before the program: see SITE in commands.ts.

What wants something the sandbox has not is put right here, each only once its
module is imported, so a python that never uses it pays nothing for it:

- multiprocessing's resource tracker is not started. It is a process of its
  own, started by the first lock or shared value — Flask's debugger makes one
  — and while any process a program started is still running, ctrl-c here
  reaches that one and not the program: Flask kept serving, and its port
  stayed taken, after a ctrl-c that seemed to stop it. What the tracker would
  clean up goes with the sandbox anyway.
- multiprocessing's locks are pipes (_padlocks.py), as its processes share no
  memory; and a Value or Array that is sent to one says so.
- urllib.request, and `requests` and botocore (boto3, `aws`) once pip has
  installed them, make their http and https requests through the browser, with its fetch (_padfetch.py). The
  sandbox's own sockets reach PyPI and nothing else; the browser reaches any
  site that answers web pages. pip keeps its sockets: it has its own copy of
  requests, which is left alone.
- pip, installing into a folder (`--target`) with --upgrade, replaces a folder
  that several packages share with the newest one's: `.deps/bin`, where their
  commands are, and namespaces like `google/`. They are merged.
- A virtual environment has no copy of pip, which this python comes without
  the means to make: it uses this one's, and installs into the environment.
- A file given to a program it starts arrives there (`pass_fds`,
  `set_inheritable`), as Flask's reloader gives on its socket.
- What os.execv and os.system start has the environment as os.environ has it
  now, and ctrl-c is for what os.system started, not for the python too.
- A program waiting for an Event or a Queue in its main thread ends at ctrl-c.
- The clocks that say how long a program has worked are read as they are here:
  this python takes them for a thousand times less.

And a program that ends for want of a package says how to have it.

Until 25 December starting a thread was refused here, and so were the servers
that start one: the engine of the time stopped for good at the first.
"""

import os
import sys


# What to change in a module once it has loaded, by its name.
_FIXES = {}


def _when_imported(name):
    def register(fix):
        _FIXES[name] = fix
        return fix

    return register


class _Fixing:
    """A module's own loader, and the fix run after it."""

    def __init__(self, loader, fix):
        self._loader = loader
        self._fix = fix

    def create_module(self, spec):
        return self._loader.create_module(spec)

    def exec_module(self, module):
        self._loader.exec_module(module)
        if _FIXES.pop(module.__name__, None):
            self._fix(module)

    def __getattr__(self, name):
        return getattr(self._loader, name)


class _Finder:
    """First on sys.meta_path: finds nothing itself, and wraps what the others find."""

    @staticmethod
    def find_spec(name, path=None, target=None):
        # Not taken away until it is used: `python -m` looks a package up twice.
        fix = _FIXES.get(name)
        if fix is None:
            return None
        for finder in sys.meta_path:
            if finder is _Finder or not hasattr(finder, "find_spec"):
                continue
            spec = finder.find_spec(name, path, target)
            if spec is not None:
                if spec.loader is not None and hasattr(spec.loader, "exec_module"):
                    spec.loader = _Fixing(spec.loader, fix)
                return spec
        return None


sys.meta_path.insert(0, _Finder)


def _clocks():
    """process_time, thread_time and os.times: of this python, clock() and times() count in the wrong unit."""
    import time

    def reading(clock, get):
        return lambda: get(clock)

    for name, clock in (("process_time", time.CLOCK_PROCESS_CPUTIME_ID), ("thread_time", time.CLOCK_THREAD_CPUTIME_ID)):
        setattr(time, name, reading(clock, time.clock_gettime))
        setattr(time, name + "_ns", reading(clock, time.clock_gettime_ns))

    def times():
        with open("/proc/self/stat") as f:
            children = int(f.read().rpartition(")")[2].split()[13]) / 100
        return os.times_result((time.process_time(), 0.0, children, 0.0, time.monotonic()))

    os.times = times


_clocks()


def _set_inheritable(fd, inheritable):
    """os.set_inheritable, which this python's C library takes and does nothing with: a file put on its own number is as asked."""
    if os.get_inheritable(fd) != bool(inheritable):
        spare = os.dup(fd)
        try:
            os.dup2(spare, fd, bool(inheritable))
        finally:
            os.close(spare)


os.set_inheritable = _set_inheritable


def _execv(path, args):
    # This python's own gives the program the variables it was started with
    # itself, and nothing set in os.environ since.
    os.execve(path, args, os.environ)


def _system(command):
    """os.system, whose shell is told nothing set in os.environ either."""
    import signal
    import subprocess
    import threading

    # ctrl-C while it runs is the command's to take, not the program's.
    before = signal.signal(signal.SIGINT, lambda *_: None) if threading.current_thread() is threading.main_thread() else None
    try:
        code = subprocess.Popen(command, shell=True).wait()
    finally:
        if before is not None:
            signal.signal(signal.SIGINT, before)
    return -code if code < 0 else code << 8


os.execv, os.system = _execv, _system


@_when_imported("threading")
def _waits_hear_ctrl_c(threading):
    """What Event, Condition and Queue wait on. This python's lock goes back to waiting when a signal comes, and says nothing."""
    import time

    allocate = threading._allocate_lock

    class Waiter:
        def __init__(self):
            self.lock = allocate()
            self.release = self.lock.release

        def acquire(self, blocking=True, timeout=-1):
            if not blocking or threading.current_thread() is not threading.main_thread():
                return self.lock.acquire(blocking, timeout)
            until = None if timeout < 0 else time.monotonic() + timeout
            while True:
                left = 0.2 if until is None else max(0, min(0.2, until - time.monotonic()))
                if self.lock.acquire(True, left):
                    return True
                if until is not None and time.monotonic() >= until:
                    return False

    threading._allocate_lock = Waiter


@_when_imported("subprocess")
def _files_passed_on(subprocess):
    """pass_fds, which this python refuses: each is put in its place in the child, by way of a number nothing has."""
    import threading

    passing = threading.local()
    execute, spawn = subprocess.Popen._execute_child, os.posix_spawnp

    def _execute_child(self, args, executable, preexec_fn, close_fds, pass_fds, *rest):
        passing.fds = sorted(map(int, pass_fds))
        try:
            return execute(self, args, executable, preexec_fn, close_fds, (), *rest)
        finally:
            passing.fds = []

    def posix_spawnp(path, argv, env, *, file_actions=(), **options):
        fds = getattr(passing, "fds", [])
        if fds:
            file_actions = [action for action in file_actions if action[0] != os.POSIX_SPAWN_CLOSE or action[1] not in fds]
            for free, fd in enumerate(fds, max(1024, fds[-1] + 1)):
                file_actions += [(os.POSIX_SPAWN_DUP2, fd, free), (os.POSIX_SPAWN_DUP2, free, fd), (os.POSIX_SPAWN_CLOSE, free)]
        return spawn(path, argv, env, **({"file_actions": file_actions} if file_actions else {}), **options)

    subprocess.Popen._execute_child = _execute_child
    os.posix_spawnp = posix_spawnp


# Where a pad's packages are, which an environment has none of (shell.ts, PYTHONPATH).
_DEPS = "/workspace/.deps"


class _SharedPip:
    """Last on sys.meta_path in an environment: this python's own pip, for one that has none."""

    @staticmethod
    def find_spec(name, path=None, target=None):
        if name != "pip":
            return None
        from importlib.machinery import PathFinder

        return PathFinder.find_spec(name, [f"{sys.base_prefix}/lib/python{sys.version_info[0]}.{sys.version_info[1]}/site-packages"])


def _in_environment():
    try:
        with open(os.path.join(sys.prefix, "pyvenv.cfg")) as f:
            shared = "include-system-site-packages = true" in f.read()
    except OSError:
        shared = False
    if not shared:
        sys.path[:] = [folder for folder in sys.path if folder != _DEPS]
    # pip installs here then, and not there; and it takes a platform's name
    # only with a folder's, so it is told that below.
    for name in ("PIP_TARGET", "PIP_UPGRADE", "PIP_PLATFORM"):
        os.environ.pop(name, None)
    sys.meta_path.append(_SharedPip)


if sys.prefix != sys.base_prefix:
    _in_environment()

    @_when_imported("pip._vendor.packaging.tags")
    def _wheels_for_here(tags):
        original = tags.platform_tags

        def platform_tags():
            yield "wasix_wasm32"
            yield from original()

        tags.platform_tags = platform_tags


@_when_imported("venv")
def _environments_that_work(venv):
    def script(path, text):
        if os.path.lexists(path):
            os.unlink(path)
        with open(path, "w") as f:
            f.write(text)

    original = venv.EnvBuilder.setup_python

    def setup_python(self, context):
        """`python` by its whole path: given only the name, this python does not find which environment it is of."""
        original(self, context)
        whole = os.path.join(context.bin_path, f"python{sys.version_info[0]}.{sys.version_info[1]}")
        for name in ("python", "python3"):
            script(os.path.join(context.bin_path, name), f"#!/bin/sh\nexec '{whole}' \"$@\"\n")

    def setup_pip(self, context):
        """`pip` in its bin, as ensurepip would leave it: the wheels that would copy it are not here."""
        for name in ("pip", "pip3", f"pip{sys.version_info[0]}.{sys.version_info[1]}"):
            script(os.path.join(context.bin_path, name), f"#!{context.env_exe}\nimport sys\nfrom pip._internal.cli.main import main\nsys.exit(main())\n")

    venv.EnvBuilder.setup_python = setup_python
    venv.EnvBuilder._setup_pip = setup_pip


# What to install for a name that is not the package's own.
_PACKAGES = {
    "attr": "attrs", "bs4": "beautifulsoup4", "Crypto": "pycryptodome", "cv2": "opencv-python-headless", "dateutil": "python-dateutil", "docx": "python-docx",
    "dotenv": "python-dotenv", "fitz": "pymupdf", "flask_cors": "flask-cors", "flask_sqlalchemy": "flask-sqlalchemy",
    "jose": "python-jose", "jwt": "pyjwt", "magic": "python-magic", "mpl_toolkits": "matplotlib", "multipart": "python-multipart", "MySQLdb": "mysqlclient",
    "OpenSSL": "pyopenssl", "PIL": "pillow", "pkg_resources": "setuptools", "pptx": "python-pptx", "psycopg2": "psycopg2-binary", "pylab": "matplotlib",
    "serial": "pyserial", "skimage": "scikit-image", "sklearn": "scikit-learn", "slugify": "python-slugify", "socks": "pysocks", "telegram": "python-telegram-bot",
    "umap": "umap-learn", "usb": "pyusb", "websocket": "websocket-client", "yaml": "pyyaml", "zmq": "pyzmq",
    "git": "GitPython",
    # A name many packages share says nothing of which.
    "google": None, "google.protobuf": "protobuf", "google.genai": "google-genai", "google.generativeai": "google-generativeai",
    "google.cloud": None, "google.cloud.storage": "google-cloud-storage", "google.cloud.bigquery": "google-cloud-bigquery", "azure": None,
}


def _package_for(name):
    """What `pip install` calls the module nobody has, or None where it is not pip's to give."""
    top = name.partition(".")[0]
    if top.startswith("_") or not top.isascii() or top in sys.stdlib_module_names:
        return None
    import importlib.util

    try:
        if importlib.util.find_spec(top) and top not in _PACKAGES:
            return None    # the package is here, and has no such part
    except (ImportError, ValueError, AttributeError):
        return None
    # A file of the pad's own that this program does not look for where it is.
    here = os.getcwd()
    if here == "/":
        return None
    for folder, folders, files in os.walk("/workspace" if (here + "/").startswith("/workspace/") else here):
        folders[:] = [f for f in folders if not f.startswith(".") and f != "node_modules"]
        if top in folders or f"{top}.py" in files:
            return None
    while name not in _PACKAGES and "." in name:
        name = name.rpartition(".")[0]
    return _PACKAGES.get(name, top.replace("_", "-"))


def _said_how(kind, error, trace):
    sys.__excepthook__(kind, error, trace)
    if kind is ModuleNotFoundError and error.name:
        try:
            package = _package_for(error.name)
        except OSError:
            return
        if package:
            print(f"\n{error.name.partition('.')[0]} is not in this pad. In the terminal: pip install {package}", file=sys.stderr)


sys.excepthook = _said_how


@_when_imported("multiprocessing.resource_tracker")
def _no_tracker(resource_tracker):
    def nothing(*args, **kwargs):
        return None

    resource_tracker.ensure_running = nothing
    resource_tracker.register = nothing
    resource_tracker.unregister = nothing


@_when_imported("multiprocessing.synchronize")
def _locks_that_are_shared(synchronize):
    import _padlocks

    _padlocks.use(synchronize)


@_when_imported("multiprocessing.heap")
def _memory_that_is_not(heap):
    import _padlocks

    _padlocks.unshared(heap)


@_when_imported("matplotlib.pyplot")
def _figures_shown_in_the_pad(pyplot):
    """plt.show(), with no window to show it in: each figure saved as a PNG
    beside the program, and the pad told to show it.

    MPLBACKEND=Agg (shell.ts) means drawing never reaches for a window
    system. What a person expects of show() is to see the plot, so it is
    saved as figure-<n>.png in the folder the program ran in, where the file
    tree shows it, and an escape the pad's terminal knows names the file so
    it opens over the editor. Then the figures are closed, as show() closes
    them once their windows are, so the next show() draws afresh.
    """
    import os
    import sys

    def show(*args, **kwargs):
        numbers = pyplot.get_fignums()
        for number in numbers:
            path = os.path.abspath(f"figure-{number}.png")
            pyplot.figure(number).savefig(path)
            if sys.stdout.isatty():
                sys.stdout.write(f"\x1b]7777;pad-image={path}\x07")
            print(f"(figure {number} saved as {os.path.relpath(path)})", flush=True)
        if numbers:
            pyplot.close("all")

    pyplot.show = show


@_when_imported("urllib.request")
def _urllib_through_the_page(request):
    import _padfetch

    def through(original):
        def open_(self, req):
            try:
                return _padfetch.urllib_response(req)
            except _padfetch.Unanswered:
                # No page answering — a command run some other way — so the
                # sandbox's own network, as it would have been.
                return original(self, req)

        return open_

    request.HTTPHandler.http_open = through(request.HTTPHandler.http_open)
    if hasattr(request, "HTTPSHandler"):
        request.HTTPSHandler.https_open = through(request.HTTPSHandler.https_open)


@_when_imported("requests.adapters")
def _requests_through_the_page(adapters):
    import _padfetch

    original = adapters.HTTPAdapter.send

    def send(self, request, stream=False, timeout=None, verify=True, cert=None, proxies=None):
        try:
            return _padfetch.requests_response(self, request, timeout)
        except _padfetch.Unanswered:
            return original(self, request, stream=stream, timeout=timeout, verify=verify, cert=cert, proxies=proxies)

    adapters.HTTPAdapter.send = send


def _aws_through_the_page(httpsession):
    import _padfetch

    package = httpsession.__name__.rpartition(".")[0]
    original = httpsession.URLLib3Session.send

    def send(self, request):
        try:
            return _padfetch.botocore_response(self, request, package)
        except _padfetch.Unanswered:
            return original(self, request)

    httpsession.URLLib3Session.send = send


# boto3's botocore, and the copy `aws` carries of its own.
_when_imported("botocore.httpsession")(_aws_through_the_page)
_when_imported("awscli.botocore.httpsession")(_aws_through_the_page)


@_when_imported("pip._internal.commands.install")
def _shared_folders_kept(install):
    import shutil

    def merge(old, new):
        """What `old` has and `new` lacks, moved into `new`, which is about to replace it."""
        for name in os.listdir(old):
            was, now = os.path.join(old, name), os.path.join(new, name)
            if not os.path.lexists(now):
                shutil.move(was, now)
            elif shared(now) and os.path.isdir(was):
                merge(was, now)

    def shared(folder):
        # A namespace: a folder of packages that is no package itself.
        return os.path.isdir(folder) and not os.path.islink(folder) and not os.path.exists(os.path.join(folder, "__init__.py"))

    original = install.InstallCommand._handle_target_dir

    def handle(self, target_dir, target_temp_dir, upgrade):
        if upgrade and os.path.isdir(target_dir):
            scheme = install.get_scheme("", home=target_temp_dir.path)
            for folder in {scheme.purelib, scheme.platlib, scheme.data}:
                if not os.path.isdir(folder):
                    continue
                for name in os.listdir(folder):
                    new, old = os.path.join(folder, name), os.path.join(target_dir, name)
                    if name.endswith(".dist-info"):
                        # The version before's record, which --target leaves beside the new one's.
                        package = name.rpartition("-")[0] + "-"
                        for other in os.listdir(target_dir):
                            if other != name and other.startswith(package) and other.endswith(".dist-info") and other.count("-") == name.count("-"):
                                shutil.rmtree(os.path.join(target_dir, other), ignore_errors=True)
                    elif folder != scheme.data or name in ("bin", "share", "etc"):
                        if shared(new) and os.path.isdir(old) and not os.path.islink(old):
                            merge(old, new)
        return original(self, target_dir, target_temp_dir, upgrade)

    install.InstallCommand._handle_target_dir = handle
