"""Imported by every python the pad starts, before the program: see SITE in commands.ts.

What wants something the sandbox has not is put right here, each only once its
module is imported, so a python that never uses it pays nothing for it:

- multiprocessing's resource tracker is not started. It is a process of its
  own, started by the first lock or shared value — Flask's debugger makes one
  — and while any process a program started is still running, ctrl-c here
  reaches that one and not the program: Flask kept serving, and its port
  stayed taken, after a ctrl-c that seemed to stop it. What the tracker would
  clean up goes with the sandbox anyway.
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
        self._fix(module)

    def __getattr__(self, name):
        return getattr(self._loader, name)


class _Finder:
    """First on sys.meta_path: finds nothing itself, and wraps what the others find."""

    @staticmethod
    def find_spec(name, path=None, target=None):
        fix = _FIXES.pop(name, None)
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
def _environments_with_pip(venv):
    def setup_pip(self, context):
        """`pip` in its bin, as ensurepip would leave it: the wheels that would copy it are not here."""
        text = f"#!{context.env_exe}\nimport sys\nfrom pip._internal.cli.main import main\nsys.exit(main())\n"
        for name in ("pip", "pip3", f"pip{sys.version_info[0]}.{sys.version_info[1]}"):
            with open(os.path.join(context.bin_path, name), "w") as f:
                f.write(text)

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
