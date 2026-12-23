//! Confining a guest to the folder that was shared.
//!
//! The guest keeps the host's real toolchain — that is the whole point of
//! lending a machine, and a container would hand them a different one. So
//! this restricts the *account* rather than replacing the environment:
//! writes are confined to the project, and the obvious credentials are made
//! unreadable.
//!
//! It is not a container and it is not a VM. A determined attacker with a
//! kernel bug gets out of it. What it stops is the ordinary case — a guest
//! reading `~/.ssh/id_rsa`, or a stray `rm -rf` outside the folder — and the
//! summary says exactly that rather than implying more.
//!
//! macOS uses Seatbelt through `sandbox-exec`. Apple has it marked
//! deprecated with no announced replacement, which is a dependency worth
//! knowing about: it is still the only documented way to apply a Seatbelt
//! profile to an arbitrary process.

use std::path::{Path, PathBuf};

/// Directories a toolchain has to write to or nothing builds. Confining
/// writes to the project alone would break `cargo`, `npm` and everything
/// else that keeps a per-user cache — which is worse than useless, because
/// people would turn the sandbox off.
const CACHE_DIRS: &[&str] = &[
    // Whole cache roots, deliberately, and not the subdirectories inside
    // them. Narrowing these to `.npm/_cacache` and the
    // like was tried and reverted: a grant whose path does not exist yet is
    // dropped on the floor (see `existing` in the landlock builder, and the
    // same is true of an sbpl subpath), and every one of these tools creates
    // its own subdirectories on demand — npm writes `_logs` on each run and
    // stages `npx` under `_npx`, cargo makes its lock files beside the
    // registry. Granting the child and not the parent means the tool cannot
    // create what it was about to use, so the narrower list works on a
    // machine where those directories already happen to exist and fails on a
    // fresh one, with an error that names npm rather than the sandbox.
    ".rustup",
    ".npm",
    ".cache",
    ".bun",
    ".deno",
    ".pnpm-store",
    ".gradle",
    ".m2",
    "go/pkg",
    "Library/Caches",
];

/// What in those a host runs, or that their own tools take orders from:
/// written by an installer now and then, not by a build. A guest who could
/// put another `rustc` in `.rustup/toolchains` had the host run it at their
/// next build, outside any sandbox.
///
/// It is the plain cases and no more. A cache is what a build reads, so a
/// guest who means to can still leave something in one — a dependency's
/// source, a compiled object — that the host's next build uses; security.md
/// says so. macOS only: Landlock has no way to say "all of this but that".
#[cfg(target_os = "macos")]
const HOST_PROGRAMS: &[&str] = &[
    ".rustup/toolchains",
    ".rustup/settings.toml",
    ".bun/bin",
    ".bun/install/global",
    ".deno/bin",
    ".gradle/init.d",
    ".gradle/init.gradle",
    ".gradle/init.gradle.kts",
    ".gradle/gradle.properties",
    ".m2/settings.xml",
    ".m2/extensions.xml",
];

/// Credentials. Read access is denied even though everything else is
/// readable — these are the files a guest has no business seeing.
///
/// macOS only: Landlock is allow-list based, so the Linux path withholds the
/// whole home directory instead of naming what to deny.
#[cfg(target_os = "macos")]
const SECRET_DIRS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".docker",
    ".azure",
    ".config/gh",
    ".config/gcloud",
    ".config/op",
    ".config/rclone",
    ".config/doctl",
    ".config/heroku",
    ".password-store",
    ".local/share/keyrings",
    ".terraform.d",
    // Coding agents keep their sign-in here, and what was said to them.
    ".claude",
    ".codex",
    ".gemini",
    "Library/Keychains",
    "Library/Group Containers/2BUA8C4S2C.com.1password",
    "Library/Application Support/1Password",
    // Browser profiles: cookies are sign-ins. Two were listed until 23
    // December, of the browsers people use.
    "Library/Application Support/Google",
    "Library/Application Support/Chromium",
    "Library/Application Support/BraveSoftware",
    "Library/Application Support/Microsoft Edge",
    "Library/Application Support/Arc",
    "Library/Application Support/Vivaldi",
    "Library/Application Support/com.operasoftware.Opera",
    "Library/Application Support/Firefox",
    "Library/Application Support/zen",
    "Library/Safari",
    "Library/Cookies",
    "Library/HTTPStorages",
    "Library/Containers/com.apple.Safari",
    // And the ones that are a browser underneath.
    "Library/Application Support/Slack",
    "Library/Application Support/discord",
    "Library/Application Support/Signal",
    "Library/Messages",
    "Library/Mail",
    // Per-session shell history, which Terminal.app turns on by default.
    ".zsh_sessions",
    ".bash_sessions",
];

#[cfg(target_os = "macos")]
const SECRET_FILES: &[&str] = &[
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
    ".config/git/credentials",
    ".cargo/credentials.toml",
    // The name it had before 1.39, still read.
    ".cargo/credentials",
    ".cache/ajar/cargo/credentials.toml",
    ".gem/credentials",
    ".pgpass",
    ".my.cnf",
    ".vault-token",
    ".s3cfg",
    ".boto",
    ".claude.json",
    // Vim's history, marks and registers — and registers hold whatever the host
    // last yanked, which is how a token gets copied from one file to another.
    //
    // It is here for a second reason, found before the first. A guest quitting
    // vim on any host that has ever used vim got `E138: Can't write viminfo
    // file` and a prompt for ENTER: vim reads the file, then fails to write the
    // merged copy beside it, because the home directory is not writable. With
    // no file to read it fails silently instead, which is why CI's fresh runners
    // never saw it and every real Mac did. Unreadable, it is no file at all, so
    // vim takes the silent path — tightening the sandbox was the fix, not
    // loosening it.
    ".viminfo",
    // Shell and REPL history: commands as typed, tokens passed as arguments
    // included. Checked on a real Mac on 2 October before adding them, since a
    // shell that cannot read its history might complain at every prompt. It is
    // the other way round, as with vim: zsh can read it but not lock it in a
    // home it cannot write, and says so on starting and on leaving; unreadable,
    // it is no file and zsh says nothing. bash and python say nothing either
    // way.
    ".zsh_history",
    ".zhistory",
    ".bash_history",
    ".python_history",
    ".node_repl_history",
    ".psql_history",
    ".mysql_history",
    ".sqlite_history",
    ".irb_history",
    ".rediscli_history",
    ".local/share/fish/fish_history",
];

/// Sockets that act as the host — anything that connects is the host, to
/// whatever the socket serves. Refused even with the network on: they are not
/// the network, they are the host's identity.
///
/// Paths, not variables. Withholding `SSH_AUTH_SOCK` never hid the agent: the
/// guest can list `/private/tmp` and find it. Until 2 October the agent only
/// measured these and warned; this refuses them.
#[cfg(target_os = "macos")]
fn identity_sockets(home: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = std::env::var_os("SSH_AUTH_SOCK")
        .map(PathBuf::from)
        .into_iter()
        .collect();
    // Docker Desktop, and the common alternatives to it.
    out.push(PathBuf::from("/var/run/docker.sock"));
    for rel in [
        ".docker/run/docker.sock",
        ".docker/desktop/docker.sock",
        ".colima/default/docker.sock",
        ".orbstack/run/docker.sock",
        ".rd/docker.sock",
    ] {
        out.push(home.join(rel));
    }
    let gnupg = std::env::var_os("GNUPGHOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".gnupg"));
    for name in [
        "S.gpg-agent",
        "S.gpg-agent.ssh",
        "S.gpg-agent.extra",
        "S.gpg-agent.browser",
    ] {
        out.push(gnupg.join(name));
    }
    out
}

/// And sockets that steer the host's other programs, by the name each gives
/// its own: a terminal multiplexer or a terminal that takes orders runs a
/// command wherever it is running, which is outside the sandbox. Refused even
/// in temp, where most of them are and where a guest's own sockets may be.
#[cfg(target_os = "macos")]
const STEERING_SOCKETS: &[&str] = &[
    // tmux, and screen in its several homes.
    "/tmux-[0-9]+/",
    "/\\.?u?screens?/",
    "/[^/]*kitty[^/]*$",
    "/[^/]*wezterm[^/]*/",
    "/zellij[^/]*/",
    "/emacs[0-9]*/",
    "/nvim[^/]*/",
    "/nvim[^/]*$",
    "/[^/]*(vscode|cursor|windsurf|zed|code)-[^/]*\\.sock$",
    // An ssh agent, as OpenSSH's own names one, and a connection it shares.
    "/ssh-[^/]*/",
    "/(cm|control|mux)-[^/]*$",
    // XQuartz, which shows a program what is typed and types for it; and a
    // podman machine, which mounts the home folder for whoever asks.
    "/com\\.apple\\.launchd\\.[^/]*/",
    "/\\.X11-unix/",
    "/podman/",
];

/// And whatever else is listening in temp as the session starts, since names
/// cannot keep up: on the machine this was written on, a dozen programs were.
/// It is the host's, being there before any guest — but a database's stays,
/// which is what a project talks to and asks for its own password.
///
/// One the host starts later, under a name not above, is not refused.
#[cfg(target_os = "macos")]
fn sockets_already_there(project: &Path) -> Vec<PathBuf> {
    use std::os::unix::fs::FileTypeExt;
    const DEEP: u8 = 4;
    const ENOUGH: usize = 50_000;
    let database = |name: &str| name.starts_with(".s.PGSQL.") || name.starts_with("mysql");
    let temp = std::env::temp_dir().canonicalize().ok();
    let mut look: Vec<(PathBuf, u8)> = std::iter::once(PathBuf::from("/private/tmp"))
        .chain(temp)
        .map(|dir| (dir, 1))
        .collect();
    let (mut found, mut seen) = (Vec::new(), 0);
    // Breadth first: what a program makes for others to find is near the top.
    let mut at = 0;
    while let Some((dir, deep)) = look.get(at).cloned() {
        at += 1;
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            seen += 1;
            if seen > ENOUGH {
                return found;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() && deep < DEEP && path != project {
                look.push((path, deep + 1));
            } else if kind.is_socket() && !database(&entry.file_name().to_string_lossy()) {
                found.push(path);
            }
        }
    }
    found
}

/// Sockets of the system's that ordinary programs need: names are looked up
/// through the first, and the second is syslog(3). The last is a toolchain's:
/// with it refused, nothing of a host's Nix works for a guest. It builds as
/// other users and gives a plain user nothing they did not have.
#[cfg(target_os = "macos")]
const SYSTEM_SOCKETS: &[&str] = &[
    "/private/var/run/mDNSResponder",
    "/private/var/run/syslog",
    "/nix/var/nix/daemon-socket/socket",
];

/// What [`Sandbox::wrap`] says the terminal is, until there is one.
const NO_TTY: &str = "TTY=/dev/null";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mode {
    /// The OS is enforcing something.
    Confined {
        mechanism: &'static str,
        /// One line each, for the panel. Written for a host deciding whether
        /// to trust this, not for a security audit.
        allows: Vec<String>,
    },
    /// Nothing between a guest and the host account.
    Open { why: String },
}

/// The hidden subcommand the agent re-execs itself as on Linux.
pub const CONFINE_ARG: &str = "__confine";

/// The hidden subcommand that tries one unix socket and exits 0 if it
/// connected. Run through [`Sandbox::wrap`], it answers the only question that
/// matters about a socket: can a guest, inside the real sandbox, reach it?
#[cfg(unix)]
pub const REACH_ARG: &str = "__reach";

/// Sockets that hold the host's identity or more. Each exists on a typical
/// developer's machine, and each is reachable by its path whether or not the
/// variable naming it was withheld — so they are measured, not assumed.
/// What a socket is, and what reaching it lets somebody do.
#[cfg(unix)]
type Exposure = (&'static str, &'static str);

#[cfg(unix)]
fn key_holding_sockets() -> Vec<(PathBuf, Exposure)> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    let mut out = Vec::new();

    const SSH: Exposure = (
        "your ssh agent",
        "they can sign in as you wherever your keys work",
    );
    if let Some(p) = std::env::var_os("SSH_AUTH_SOCK") {
        out.push((PathBuf::from(p), SSH));
    }

    const DOCKER: Exposure = (
        "the Docker socket",
        "anyone who can reach it can mount and read anything on this machine",
    );
    out.push((PathBuf::from("/var/run/docker.sock"), DOCKER));
    out.push((PathBuf::from("/run/docker.sock"), DOCKER));
    if let Some(r) = &runtime {
        out.push((r.join("docker.sock"), DOCKER));
        out.push((r.join("podman/podman.sock"), DOCKER));
    }
    if let Some(h) = &home {
        out.push((h.join(".docker/run/docker.sock"), DOCKER));
        out.push((h.join(".docker/desktop/docker.sock"), DOCKER));
    }

    const GPG: Exposure = (
        "your gpg agent",
        "they can sign and decrypt with your keys while it holds them unlocked",
    );
    let gnupg = std::env::var_os("GNUPGHOME")
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".gnupg")));
    if let Some(g) = gnupg {
        out.push((g.join("S.gpg-agent"), GPG));
    }
    if let Some(r) = &runtime {
        out.push((r.join("gnupg/S.gpg-agent"), GPG));
    }

    const BUS: Exposure = (
        "your desktop session bus",
        "it hands out saved passwords from the keyring while it is unlocked, and starts programs \
         as you, outside the sandbox",
    );
    let bus = std::env::var("DBUS_SESSION_BUS_ADDRESS")
        .ok()
        .and_then(|a| {
            a.split(',')
                .find_map(|kv| kv.strip_prefix("unix:path=").map(PathBuf::from))
        })
        .or_else(|| runtime.as_ref().map(|r| r.join("bus")));
    if let Some(b) = bus {
        out.push((b, BUS));
    }

    const DISPLAY: Exposure = (
        "your desktop's X server",
        "it shows a program what you type, and types for it",
    );
    for entry in std::fs::read_dir("/tmp/.X11-unix").into_iter().flatten() {
        out.extend(entry.ok().map(|e| (e.path(), DISPLAY)));
    }

    const STEERED: Exposure = (
        "a terminal or an editor of yours that takes orders",
        "it runs a command for whoever asks, as you and outside the sandbox",
    );
    let tmux = std::env::var("TMUX")
        .ok()
        .and_then(|v| v.split(',').next().map(PathBuf::from));
    let near = [PathBuf::from("/tmp"), PathBuf::from("/run/screen")];
    let found = steering_sockets(near.into_iter().chain(runtime));
    out.extend(tmux.into_iter().chain(found).map(|p| (p, STEERED)));

    out.into_iter().filter(|(p, _)| p.exists()).collect()
}

/// Sockets of a multiplexer, a terminal or an editor, found by the names they
/// give their own. The macOS profile refuses these; Landlock has no rule for a
/// unix socket with a path, so on Linux one that is running is a way out, and
/// all there is to do is say so. A few are enough: one that answers is news.
#[cfg(unix)]
fn steering_sockets(folders: impl Iterator<Item = PathBuf>) -> Vec<PathBuf> {
    use std::os::unix::fs::FileTypeExt;
    const NAMES: &[&str] = &[
        "tmux-", "screen", "kitty", "wezterm", "zellij", "emacs", "nvim", "vscode-", "cursor-",
    ];
    const ENOUGH: usize = 8;
    let named = |p: &Path| {
        let p = p.to_string_lossy();
        NAMES.iter().any(|n| p.contains(n))
    };
    let mut found = Vec::new();
    let mut look: Vec<(PathBuf, u8)> = folders.map(|f| (f, 0)).collect();
    while let Some((folder, deep)) = look.pop() {
        for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if !named(&path) {
                continue;
            }
            if kind.is_socket() {
                found.push(path);
            } else if kind.is_dir() && deep < 3 {
                look.push((path, deep + 1));
            }
            if found.len() >= ENOUGH {
                return found;
            }
        }
    }
    found
}

pub struct Sandbox {
    pub mode: Mode,
    /// Passed directly to `sandbox-exec`, so no guest-writable pathname can
    /// replace the policy between construction and process launch.
    profile: Option<String>,
    project: PathBuf,
    network: bool,
}

/// Temp, as each system has it: writable, since a toolchain that cannot use
/// TMPDIR does nothing.
#[cfg(target_os = "macos")]
const TEMP_DIRS: &[&str] = &[
    "/tmp",
    "/private/tmp",
    "/private/var/folders",
    "/var/folders",
];
#[cfg(not(target_os = "macos"))]
const TEMP_DIRS: &[&str] = &["/tmp", "/var/tmp"];

impl Sandbox {
    pub fn is_confined(&self) -> bool {
        matches!(self.mode, Mode::Confined { .. })
    }

    /// Whether a guest's shell could write to `path`, or put something else
    /// in its place: what the agent asks before it keeps or runs anything
    /// there itself. With no sandbox a guest is the host, and the question
    /// has no answer worth acting on.
    pub fn may_be_written(&self, path: &Path) -> bool {
        if !self.is_confined() {
            return false;
        }
        let home = std::env::var_os("HOME").map(PathBuf::from);
        #[cfg(target_os = "macos")]
        if home.iter().any(|h| {
            HOST_PROGRAMS
                .iter()
                .any(|kept| path.starts_with(h.join(kept)))
        }) {
            return false;
        }
        let caches = home
            .iter()
            .flat_map(|h| CACHE_DIRS.iter().map(|c| h.join(c)));
        std::iter::once(self.project.clone())
            .chain(TEMP_DIRS.iter().map(PathBuf::from))
            .chain(caches)
            .any(|granted| {
                path.starts_with(&granted)
                    || granted
                        .canonicalize()
                        .is_ok_and(|real| path.starts_with(real))
            })
    }

    /// Turn a shell into the command that actually gets spawned.
    ///
    /// macOS wraps it in `sandbox-exec`. Linux re-execs *this binary* as a
    /// launcher, because Landlock restricts the calling process and cannot be
    /// applied to one that is already running — so something has to restrict
    /// itself and then `exec` the shell.
    pub fn wrap(&self, shell: &str) -> (String, Vec<String>) {
        match &self.mode {
            Mode::Confined { mechanism, .. } if *mechanism == "seatbelt" => {
                let profile = match &self.profile {
                    Some(p) => p.clone(),
                    None => return (shell.to_string(), Vec::new()),
                };
                (
                    "/usr/bin/sandbox-exec".to_string(),
                    vec![
                        "-D".to_string(),
                        NO_TTY.to_string(),
                        "-p".to_string(),
                        profile,
                        shell.to_string(),
                    ],
                )
            }
            Mode::Confined { mechanism, .. } if *mechanism == "landlock" => {
                let me = std::env::current_exe()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|_| "ajar".to_string());
                (
                    me,
                    vec![
                        CONFINE_ARG.to_string(),
                        self.project.display().to_string(),
                        if self.network { "net" } else { "no-net" }.to_string(),
                        "--".to_string(),
                        shell.to_string(),
                    ],
                )
            }
            _ => (shell.to_string(), Vec::new()),
        }
    }

    /// The command of [`Sandbox::wrap`], told which terminal it is for: the
    /// only one its shell may then write to. All of them were allowed until
    /// 23 December, the host's own included — to read what is typed there,
    /// and to print what looks like it came from there.
    pub fn for_tty(args: &mut [String], tty: Option<PathBuf>) {
        // On Linux there is none to tell: the launcher is on it, and looks.
        if let (Some(tty), Some(arg)) = (tty, args.iter_mut().find(|a| *a == NO_TTY)) {
            *arg = format!("TTY={}", tty.display());
        }
    }

    /// One paragraph a host can actually read.
    pub fn summary(&self) -> String {
        match &self.mode {
            Mode::Confined { mechanism, allows } => {
                format!("sandboxed with {mechanism} — {}", allows.join(", "))
            }
            Mode::Open { why } => format!("no sandbox: {why}"),
        }
    }

    /// What this machine's sandbox cannot enforce, said before the link is.
    pub fn gaps(&self) -> Vec<String> {
        match &self.mode {
            #[cfg(target_os = "linux")]
            Mode::Confined { mechanism, .. } if *mechanism == "landlock" => linux::gaps(),
            // No rule a profile can hold stops this: tried on 23 December
            // with every one that names a process or a sysctl, and with
            // everything refused but what a shell needs to start. The
            // programs macOS comes with are kept from it by the system.
            #[cfg(target_os = "macos")]
            Mode::Confined { .. } => vec![
                "macOS lets a guest read the environment of your other running programs — a \
                 token exported in another terminal can be read from what you started there"
                    .to_string(),
            ],
            _ => Vec::new(),
        }
    }

    /// Key-holding sockets a guest can connect to from inside this sandbox,
    /// one sentence each.
    ///
    /// Measured by running this binary through the same wrapper a guest's shell
    /// gets, rather than reasoned about from the rules: a rule set read on paper
    /// cannot say whether a connect will be refused, and a warning that is wrong
    /// in either direction is the thing this project keeps having to undo.
    /// Withholding `SSH_AUTH_SOCK` does not hide the socket — its path sits in a
    /// temp directory the guest can list.
    #[cfg(unix)]
    pub fn reachable_sockets(&self) -> Vec<String> {
        // With no sandbox the notice already says a guest has everything.
        if !self.is_confined() {
            return Vec::new();
        }
        let Ok(me) = std::env::current_exe() else {
            return Vec::new();
        };
        let mut said: Vec<&str> = Vec::new();
        let mut out = Vec::new();
        for (path, (what, consequence)) in key_holding_sockets() {
            if said.contains(&what) {
                continue;
            }
            let (program, mut args) = match &self.mode {
                // The Landlock launcher probes in its own process once it has
                // restricted itself. Exec'ing this binary instead would fail:
                // it is installed under the home directory, which the sandbox
                // hides, so every socket would read as unreachable — a
                // reassurance produced by the probe breaking.
                Mode::Confined { mechanism, .. } if *mechanism == "landlock" => {
                    self.wrap(REACH_ARG)
                }
                _ => {
                    let (program, mut args) = self.wrap(&me.display().to_string());
                    args.push(REACH_ARG.to_string());
                    (program, args)
                }
            };
            args.push(path.display().to_string());
            let reached = std::process::Command::new(program)
                .args(args)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if reached {
                said.push(what);
                out.push(format!(
                    "a guest can reach {what} at {} — {consequence}",
                    path.display()
                ));
            }
        }
        out
    }

    #[cfg(not(unix))]
    pub fn reachable_sockets(&self) -> Vec<String> {
        Vec::new()
    }

    /// Deliberately unsandboxed, with the reason recorded.
    pub fn open(why: &str) -> Self {
        Sandbox {
            mode: Mode::Open { why: why.into() },
            profile: None,
            project: PathBuf::new(),
            network: true,
        }
    }

    /// Build a sandbox for this project, or explain why there isn't one.
    pub fn build(project: &Path, allow_network: bool) -> Self {
        #[cfg(target_os = "macos")]
        {
            match macos::profile(project, allow_network) {
                Ok((profile, allows)) => Sandbox {
                    mode: Mode::Confined {
                        mechanism: "seatbelt",
                        allows,
                    },
                    profile: Some(profile),
                    project: project.to_path_buf(),
                    network: allow_network,
                },
                Err(why) => Sandbox {
                    mode: Mode::Open { why },
                    profile: None,
                    project: project.to_path_buf(),
                    network: true,
                },
            }
        }
        #[cfg(target_os = "linux")]
        {
            match linux::available() {
                Ok(abi) => Sandbox {
                    mode: Mode::Confined {
                        mechanism: "landlock",
                        allows: linux::describe(abi, allow_network),
                    },
                    profile: None,
                    project: project.to_path_buf(),
                    network: allow_network,
                },
                Err(why) => Sandbox {
                    mode: Mode::Open { why },
                    profile: None,
                    project: project.to_path_buf(),
                    network: true,
                },
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (project, allow_network);
            Sandbox {
                mode: Mode::Open {
                    why: "no sandbox is implemented for this platform".into(),
                },
                profile: None,
                project: PathBuf::new(),
                network: true,
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::fmt::Write as _;

    /// SBPL string literals are double-quoted with backslash escapes. A path
    /// containing a quote would otherwise end the literal early and change
    /// what the rest of the profile means.
    fn quote(path: &str) -> String {
        let mut out = String::with_capacity(path.len() + 2);
        out.push('"');
        for ch in path.chars() {
            if ch == '"' || ch == '\\' {
                out.push('\\');
            }
            out.push(ch);
        }
        out.push('"');
        out
    }

    /// Both the path as given and its canonical form. On macOS `/tmp` is a
    /// symlink to `/private/tmp`, and Seatbelt matches the resolved path — a
    /// rule naming only one of them silently does nothing.
    fn both_forms(path: &Path) -> Vec<String> {
        let mut out = vec![path.display().to_string()];
        if let Ok(real) = path.canonicalize() {
            let real = real.display().to_string();
            if !out.contains(&real) {
                out.push(real);
            }
        }
        out
    }

    fn home() -> Option<PathBuf> {
        std::env::var_os("HOME").map(PathBuf::from)
    }

    pub fn profile(project: &Path, allow_network: bool) -> Result<(String, Vec<String>), String> {
        if !Path::new("/usr/bin/sandbox-exec").exists() {
            return Err("sandbox-exec is missing from this system".into());
        }
        let home = home().ok_or_else(|| "HOME is not set".to_string())?;

        let mut sbpl = String::from("(version 1)\n(allow default)\n\n");

        // ---- writes ------------------------------------------------------
        sbpl.push_str(";; deny every write, then hand back the ones a\n");
        sbpl.push_str(";; toolchain genuinely needs\n(deny file-write*)\n\n(allow file-write*\n");
        let mut writable = Vec::new();
        for form in both_forms(project) {
            let _ = writeln!(sbpl, "  (subpath {})", quote(&form));
            writable.push(form);
        }
        for dir in TEMP_DIRS {
            let _ = writeln!(sbpl, "  (subpath {})", quote(dir));
        }
        for cache in CACHE_DIRS {
            for form in both_forms(&home.join(cache)) {
                let _ = writeln!(sbpl, "  (subpath {})", quote(&form));
            }
        }
        for dev in [
            "/dev/null",
            "/dev/zero",
            "/dev/stdout",
            "/dev/stderr",
            "/dev/tty",
        ] {
            let _ = writeln!(sbpl, "  (literal {})", quote(dev));
        }
        sbpl.push_str(")\n\n");

        // Each of those is a grant of the folder itself as well as of what is
        // in it, and so of moving it elsewhere and leaving a link in its
        // place — which the agent, asked by a guest's page for a file in "the
        // shared folder", then followed to wherever the link led.
        sbpl.push_str(";; in them, not them: none is moved away or replaced\n");
        sbpl.push_str("(deny file-write*\n");
        for form in both_forms(project) {
            let _ = writeln!(sbpl, "  (literal {})", quote(&form));
        }
        for cache in CACHE_DIRS {
            // One that is not there yet has to be made by whoever needs it.
            for form in both_forms(&home.join(cache)) {
                if Path::new(&form).exists() {
                    let _ = writeln!(sbpl, "  (literal {})", quote(&form));
                }
            }
        }
        sbpl.push_str(";; the host's own programs, in the caches beside them\n");
        for kept in HOST_PROGRAMS {
            for form in both_forms(&home.join(kept)) {
                let _ = writeln!(sbpl, "  (subpath {})", quote(&form));
            }
        }
        sbpl.push_str(")\n\n");

        // ---- terminals ---------------------------------------------------
        sbpl.push_str(";; this shell's own terminal, and nobody else's\n");
        sbpl.push_str("(deny file-read-data file-write* file-ioctl (regex #\"^/dev/(tty[a-z0-9]+|pty.*)$\"))\n");
        sbpl.push_str("(allow file-read* file-write* file-ioctl (literal (param \"TTY\")))\n\n");

        // ---- the host's other programs -----------------------------------
        sbpl.push_str(";; not signalled, not debugged, and not asked to do anything:\n");
        sbpl.push_str(";; what they do is done outside the sandbox\n");
        sbpl.push_str("(deny signal)\n(allow signal (target same-sandbox))\n");
        sbpl.push_str("(deny mach-priv-task-port)\n");
        sbpl.push_str("(allow mach-priv-task-port (target same-sandbox))\n");
        sbpl.push_str("(deny lsopen)\n(deny appleevent-send)\n");
        sbpl.push_str("(deny mach-lookup (global-name-prefix \"com.apple.pasteboard.\"))\n\n");

        // ---- credentials -------------------------------------------------
        sbpl.push_str(";; readable by default, except the things a guest has\n");
        sbpl.push_str(";; no business seeing\n(deny file-read*\n");
        // Where each leads as well as its name: kept in a folder of dotfiles
        // and linked to from here, as many people keep them, a file was read
        // by the path it really has.
        for dir in SECRET_DIRS {
            let dir = home.join(dir);
            for form in both_forms(&dir) {
                let _ = writeln!(sbpl, "  (subpath {})", quote(&form));
            }
            let entries = std::fs::read_dir(&dir).into_iter().flatten().flatten();
            for entry in entries.filter(|e| e.file_type().is_ok_and(|t| t.is_symlink())) {
                if let Ok(real) = entry.path().canonicalize() {
                    let real = real.display().to_string();
                    let _ = writeln!(sbpl, "  (subpath {})", quote(&real));
                }
            }
        }
        // A history file moved by HISTFILE is the same history.
        let moved = std::env::var_os("HISTFILE").map(PathBuf::from);
        for file in SECRET_FILES.iter().map(|f| home.join(f)).chain(moved) {
            if file == Path::new("/dev/null") {
                continue;
            }
            for form in both_forms(&file) {
                let _ = writeln!(sbpl, "  (literal {})", quote(&form));
            }
        }
        sbpl.push_str(")\n");

        // ---- sockets that act as the host --------------------------------
        sbpl.push_str("\n;; unix sockets are other programs of this machine: a\n");
        sbpl.push_str(";; guest's own, and the few the system needs\n");
        sbpl.push_str("(deny network-outbound (remote unix-socket))\n(allow network-outbound\n");
        for form in both_forms(project) {
            let _ = writeln!(sbpl, "  (remote unix-socket (subpath {}))", quote(&form));
        }
        for dir in TEMP_DIRS {
            let _ = writeln!(sbpl, "  (remote unix-socket (subpath {}))", quote(dir));
        }
        for socket in SYSTEM_SOCKETS {
            let _ = writeln!(
                sbpl,
                "  (remote unix-socket (path-literal {}))",
                quote(socket)
            );
        }
        sbpl.push_str(")\n;; the ones that act as the host, or steer what the host\n");
        sbpl.push_str(";; is running, refused wherever they are\n(deny network-outbound\n");
        for name in STEERING_SOCKETS {
            for temp in ["/private/tmp", "/private/var/folders"] {
                let _ = writeln!(
                    sbpl,
                    "  (remote unix-socket (path-regex #\"^{temp}/(.*/)?{}\"))",
                    name.trim_start_matches('/')
                );
            }
        }
        // launchd's ssh agent, wherever this login put it. Seatbelt matches
        // the resolved path, so /tmp is written as /private/tmp.
        sbpl.push_str(
            "  (remote unix-socket (path-regex #\"^/private/tmp/com\\.apple\\.launchd\\.[^/]+/Listeners$\"))\n",
        );
        // tmux keeps its own where this says, when it is not in temp.
        let tmux = std::env::var("TMUX")
            .ok()
            .and_then(|v| v.split(',').next().map(PathBuf::from));
        let there = sockets_already_there(project);
        for path in identity_sockets(&home).into_iter().chain(tmux).chain(there) {
            for form in both_forms(&path) {
                let _ = writeln!(
                    sbpl,
                    "  (remote unix-socket (path-literal {}))",
                    quote(&form)
                );
            }
        }
        sbpl.push_str(")\n");

        if !allow_network {
            sbpl.push_str("\n;; no outbound anything\n(deny network*)\n");
        }

        let allows = vec![
            "writes confined to the shared folder, temp and build caches".to_string(),
            "the usual credential files, browser profiles and shell history unreadable; your \
             other terminals, and what your other programs listen on, refused"
                .to_string(),
            if allow_network {
                "network allowed".to_string()
            } else {
                "no network".to_string()
            },
        ];
        Ok((sbpl, allows))
    }
}

#[cfg(target_os = "linux")]
pub mod linux {
    use super::*;
    use landlock::{
        path_beneath_rules, Access, AccessFs, AccessNet, CompatLevel, Compatible, Ruleset,
        RulesetAttr, RulesetCreatedAttr, RulesetStatus, Scope, ABI,
    };

    /// The newest ABI this has been written and attacked against.
    ///
    /// It was ABI 1 until September 2026, and that was a hole rather than a
    /// cautious floor: ABI 1 has no notion of truncation, so `truncate(2)` —
    /// which takes a path and needs no writable file descriptor — emptied any
    /// file the host owned, anywhere, from a shell that could not write a byte
    /// outside the folder. ABI 6 governs truncation and stops a guest
    /// signalling processes outside its own terminal, which includes this agent.
    ///
    /// Older kernels get what they support and the summary names what is
    /// missing. Newer ABIs are not reached for until someone has run
    /// `scripts/linux-sandbox.sh` on a kernel that has them.
    pub const TARGET: ABI = ABI::V6;

    /// Whether the running kernel will actually enforce a ruleset built by
    /// `build`.
    ///
    /// Asked as a hard requirement, and that is the whole point. The crate's
    /// default is best effort, under which an unsupported right is dropped
    /// without an error and `create()` still succeeds — so every one of these
    /// probes used to answer "yes" on every kernel. A host on Linux 6.1 was told
    /// "no outbound network" and given a shell that could reach anything.
    fn enforced(build: impl FnOnce(Ruleset) -> Result<Ruleset, landlock::RulesetError>) -> bool {
        build(Ruleset::default().set_compatibility(CompatLevel::HardRequirement))
            .and_then(|r| r.create())
            .is_ok()
    }

    /// Landlock has been in the kernel since 5.13, but a distribution can
    /// leave it out of the active LSM list, in which case the syscall exists
    /// and enforces nothing. Ask for the ABI rather than assuming.
    pub fn available() -> Result<ABI, String> {
        let abi = ABI::V1;
        if enforced(|r| r.handle_access(AccessFs::from_all(abi))) {
            Ok(abi)
        } else {
            Err("landlock is not enabled on this kernel".into())
        }
    }

    /// Whether this kernel can refuse outbound TCP.
    ///
    /// Network rules arrived in ABI 4 (Linux 6.7). Older kernels can still
    /// confine the filesystem, so this is asked separately rather than
    /// refusing to sandbox at all.
    pub fn can_restrict_network() -> bool {
        enforced(|r| r.handle_access(AccessNet::ConnectTcp))
    }

    /// Whether this kernel can refuse `truncate(2)` outside the grants. ABI 3,
    /// Linux 6.2.
    pub fn can_refuse_truncation() -> bool {
        enforced(|r| r.handle_access(AccessFs::Truncate))
    }

    /// Whether this kernel can stop a guest signalling processes it did not
    /// start. ABI 6, Linux 6.12.
    pub fn can_scope_signals() -> bool {
        enforced(|r| r.scope(Scope::Signal))
    }

    pub fn describe(_abi: ABI, allow_network: bool) -> Vec<String> {
        vec![
            "writes confined to the shared folder, temp and build caches".to_string(),
            "the rest of your home directory unreadable — ssh, cloud, browser".to_string(),
            match (allow_network, can_restrict_network()) {
                (true, _) => "network allowed".to_string(),
                // TCP is what Landlock can refuse. Said until 23 December as
                // "no outbound network", with UDP going out as before.
                (false, true) => "no outbound TCP (UDP still goes out)".to_string(),
                // Said plainly rather than implied. A flag that reports
                // success while enforcing nothing is worse than one that
                // admits it cannot.
                (false, false) => {
                    "network NOT restricted — this kernel is older than 6.7".to_string()
                }
            },
        ]
    }

    /// What this kernel cannot enforce, in words a host can act on.
    ///
    /// Kept out of the one-line summary and put where the panel wraps text:
    /// these are the sentences that change whether somebody sends the link.
    pub fn gaps() -> Vec<String> {
        let mut out = Vec::new();
        if !can_refuse_truncation() {
            out.push(
                "this kernel is older than 6.2, so a guest can still empty any file you own by \
                 truncating it — outside the shared folder too"
                    .to_string(),
            );
        }
        if !can_scope_signals() {
            out.push(
                "this kernel is older than 6.12, so a guest can signal your other processes — \
                 including this one, which ends the session"
                    .to_string(),
            );
        }
        out
    }

    fn home() -> PathBuf {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/"))
    }

    /// Everything outside the home directory, granted read and execute.
    ///
    /// Landlock is allow-list only — there is no way to say "everything
    /// except this". So instead of granting `/` and trying to carve out
    /// `~/.ssh`, grant each top-level directory *except* the one home lives
    /// under, and then hand back only the parts of home that are needed.
    ///
    /// That makes Linux stricter than macOS here: the whole home directory is
    /// invisible apart from what is listed, rather than just the credential
    /// directories we happened to think of.
    fn system_paths(home: &Path) -> Vec<PathBuf> {
        // The top-level directory home sits under — `/home` for a normal
        // account, `/root` for root. `Ancestors` only walks upward, so take
        // the last one whose parent is `/`.
        let home_root = home
            .ancestors()
            .filter(|p| p.parent() == Some(Path::new("/")))
            .map(|p| p.to_path_buf())
            .last();

        let mut out = Vec::new();
        let Ok(entries) = std::fs::read_dir("/") else {
            return vec![PathBuf::from("/usr"), PathBuf::from("/bin")];
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if Some(&path) == home_root.as_ref() {
                continue;
            }
            // Two that are not granted whole: `/dev` holds every terminal the
            // host has open, and `/run/user` what their desktop keeps for
            // them alone — a registry's sign-in, an X server's cookie.
            match path.to_str() {
                Some("/dev") => out.extend(DEVICES.iter().map(PathBuf::from)),
                Some("/run") => out.extend(
                    std::fs::read_dir(&path)
                        .into_iter()
                        .flatten()
                        .flatten()
                        .map(|e| e.path())
                        .filter(|p| p != Path::new("/run/user")),
                ),
                _ => out.push(path),
            }
        }
        out
    }

    /// What of `/dev` a guest may open.
    const DEVICES: &[&str] = &[
        "/dev/null",
        "/dev/zero",
        "/dev/full",
        "/dev/random",
        "/dev/urandom",
        "/dev/tty",
        "/dev/ptmx",
    ];

    /// This shell's own terminal, which is the launcher's. `/dev/pts` was
    /// granted whole until 23 December, and so were the host's other windows:
    /// to read what is typed there, and to print what looks like it came from
    /// there. What it costs is a program that makes terminals of its own —
    /// tmux, `script` — which cannot be given the one it makes.
    fn own_tty() -> Option<PathBuf> {
        let tty = std::fs::read_link("/proc/self/fd/0").ok()?;
        tty.starts_with("/dev/pts").then_some(tty)
    }

    /// Home entries a shell and a toolchain cannot start without. Config, not
    /// credentials — everything else under home stays invisible.
    const HOME_READABLE: &[&str] = &[
        ".zshrc",
        ".zshenv",
        ".zprofile",
        ".bashrc",
        ".bash_profile",
        ".profile",
        ".inputrc",
        ".oh-my-zsh",
        ".terminfo",
        ".gitconfig",
        // Rustup installs its executable proxies here. Cargo's mutable home is
        // redirected to the guest cache, so this directory can remain read-only
        // and cannot expose credentials.toml.
        ".cargo/bin",
        // What the rc files above source. Left out, every guest shell opened
        // with `Permission denied` for each one — three lines of apparent
        // breakage before the first prompt on an ordinary Rust-and-Node setup
        // — and the tools they put on PATH were missing, so a host who
        // installed Node with nvm had no `node` for guests at all. Each is a
        // PATH script or a toolchain's own install root, not configuration
        // with secrets in it; `.npmrc`, `.gem/credentials` and the like stay
        // out. Ubuntu's stock .bashrc sources `.bash_aliases` when it exists.
        ".cargo/env",
        ".local/bin/env",
        ".bash_aliases",
        ".nvm",
        ".pyenv",
        ".rbenv",
        ".asdf",
        ".sdkman",
        ".volta",
    ];

    /// Restrict this process, then become the shell.
    ///
    /// Landlock applies to the calling thread and is inherited across `exec`,
    /// so the only way to confine a pty's shell is for something to restrict
    /// itself and then turn into it.
    pub fn confine_and_exec(args: Vec<std::ffi::OsString>) -> anyhow::Result<()> {
        use std::os::unix::process::CommandExt;

        let mut it = args.into_iter();
        let project = PathBuf::from(it.next().unwrap_or_default());
        let network = it.next().map(|s| s == *"net").unwrap_or(true);
        // Skip the `--` separator.
        let _ = it.next();
        let program = it.next().ok_or_else(|| anyhow::anyhow!("nothing to run"))?;
        let rest: Vec<std::ffi::OsString> = it.collect();
        let _ = network;

        // Writable paths get every write right of the target ABI, which now
        // includes truncation and cross-directory renames: handled but never
        // granted anywhere else, both are refused outside these paths.
        let abi = TARGET;
        let read = AccessFs::from_read(abi);
        let write = AccessFs::from_write(abi) | read;
        let home = home();

        let mut writable: Vec<PathBuf> = vec![project.clone()];
        if let Ok(real) = project.canonicalize() {
            if real != project {
                writable.push(real);
            }
        }
        writable.extend(TEMP_DIRS.iter().map(PathBuf::from));
        for dev in [
            "/dev/null",
            "/dev/zero",
            "/dev/full",
            "/dev/tty",
            "/dev/ptmx",
        ] {
            writable.push(PathBuf::from(dev));
        }
        writable.extend(own_tty());
        for cache in CACHE_DIRS {
            writable.push(home.join(cache));
        }

        let mut readable = system_paths(&home);
        for entry in HOME_READABLE {
            readable.push(home.join(entry));
        }

        // Paths that do not exist cannot be granted, and a missing cache
        // directory is not a reason to refuse to start.
        let existing =
            |v: Vec<PathBuf>| -> Vec<PathBuf> { v.into_iter().filter(|p| p.exists()).collect() };

        // Cutting off the network means handling the access and then adding
        // no rule for it: Landlock only grants, so an unmentioned port is a
        // refused one.
        //
        // Best effort, deliberately, unlike the probes above: an older kernel
        // should still get the filesystem rules it can enforce. What it cannot
        // is said by `gaps()` before the link is printed.
        //
        // Scoping means a process in this terminal cannot signal, or reach an
        // abstract socket of, anything outside it. The cost is that a sibling
        // terminal is outside it too, so `kill` of a server started in another
        // tab is refused — stop it from the tab that started it.
        let mut ruleset = Ruleset::default()
            .handle_access(AccessFs::from_all(abi))?
            .scope(Scope::Signal | Scope::AbstractUnixSocket)?;
        let restricting_network = !network && can_restrict_network();
        if restricting_network {
            ruleset = ruleset.handle_access(AccessNet::ConnectTcp)?;
        }

        let status = ruleset
            .create()?
            .add_rules(path_beneath_rules(existing(readable), read))?
            .add_rules(path_beneath_rules(existing(writable), write))?
            .restrict_self()?;

        if status.ruleset == RulesetStatus::NotEnforced {
            anyhow::bail!("landlock accepted the rules but is not enforcing them");
        }
        if !network && !restricting_network {
            // The caller asked for no network and this kernel cannot give it.
            // Starting anyway while reporting success is how a security flag
            // becomes decorative.
            anyhow::bail!(
                "--no-network needs landlock ABI 4 (linux 6.7); this kernel cannot enforce it"
            );
        }

        // The socket probe, answered from inside the ruleset a guest's shell
        // gets rather than by a process that would first need to exec.
        if program == REACH_ARG {
            let reached = rest
                .first()
                .is_some_and(|p| std::os::unix::net::UnixStream::connect(p).is_ok());
            std::process::exit(if reached { 0 } else { 1 });
        }

        let mut cmd = std::process::Command::new(&program);
        cmd.args(rest);
        // `exec` replaces this process, so nothing after it runs.
        Err(cmd.exec().into())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    struct Fixture {
        project: PathBuf,
        outside: PathBuf,
        sandbox: Sandbox,
    }

    /// Fixtures live under HOME, not in temp.
    ///
    /// Temp is deliberately writable — every toolchain needs it — so a test
    /// that puts its "outside" file there is testing nothing. The location a
    /// host actually cares about is their home directory.
    fn fixture(name: &str, network: bool) -> Fixture {
        let root = PathBuf::from(std::env::var("HOME").unwrap())
            .join(".ajar-sandbox-tests")
            .join(name);
        let _ = fs::remove_dir_all(&root);
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("readme.md"), "hello\n").unwrap();
        let outside = root.join("outside.txt");
        fs::write(&outside, "not yours\n").unwrap();
        let project = project.canonicalize().unwrap();
        let sandbox = Sandbox::build(&project, network);
        Fixture {
            project,
            outside,
            sandbox,
        }
    }

    /// Run a shell command inside the sandbox, from the project directory.
    fn run(f: &Fixture, script: &str) -> (bool, String) {
        let (cmd, args) = f.sandbox.wrap("/bin/sh");
        let out = Command::new(cmd)
            .args(args)
            .arg("-c")
            .arg(script)
            .current_dir(&f.project)
            .output()
            .expect("spawn");
        (
            out.status.success(),
            format!(
                "{}{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            ),
        )
    }

    #[test]
    fn temp_is_writable_and_the_summary_admits_it() {
        // Not a leak so much as a compromise: confining writes to the project
        // alone breaks anything that uses TMPDIR, which is nearly everything.
        // It should be stated, not discovered.
        let f = fixture("temp", true);
        let probe = std::env::temp_dir().join("ajar-temp-probe");
        let (ok, out) = run(&f, &format!("echo x > {}", probe.display()));
        assert!(
            ok,
            "temp was not writable, which breaks most toolchains: {out}"
        );
        let _ = fs::remove_file(&probe);
        assert!(
            f.sandbox.summary().contains("temp"),
            "the summary should mention temp: {}",
            f.sandbox.summary()
        );
    }

    #[test]
    fn a_sandbox_is_actually_built() {
        let f = fixture("built", true);
        assert!(f.sandbox.is_confined(), "{}", f.sandbox.summary());
        assert!(f.sandbox.summary().contains("seatbelt"));
    }

    #[test]
    fn work_inside_the_project_is_unaffected() {
        let f = fixture("inside", true);
        let (ok, out) = run(&f, "echo written > new.txt && cat new.txt && cat readme.md");
        assert!(ok, "ordinary work was blocked: {out}");
        assert!(out.contains("written") && out.contains("hello"), "{out}");
    }

    #[test]
    fn writing_outside_the_project_is_refused() {
        let f = fixture("outside", true);
        let escape = f.outside.parent().unwrap().join("escaped.txt");
        let (_, out) = run(&f, &format!("echo x > {}", escape.display()));
        assert!(
            !escape.exists(),
            "a guest wrote outside the shared folder: {out}"
        );
    }

    #[test]
    fn deleting_outside_the_project_is_refused() {
        let f = fixture("delete", true);
        let (_, out) = run(&f, &format!("rm -f {}", f.outside.display()));
        assert!(
            f.outside.exists(),
            "a guest deleted a file outside the folder: {out}"
        );
    }

    #[test]
    fn credentials_are_unreadable() {
        let f = fixture("creds", true);
        let home = std::env::var("HOME").unwrap();
        // Read whatever really exists rather than planting a decoy, so the
        // test fails if the profile stops covering the real location.
        let (_, out) = run(
            &f,
            &format!("cat {home}/.ssh/* 2>&1; ls {home}/.aws 2>&1; true"),
        );
        assert!(
            !out.contains("PRIVATE KEY") && !out.contains("BEGIN OPENSSH"),
            "a private key was readable inside the sandbox"
        );
        assert!(
            out.contains("Operation not permitted") || out.contains("No such file"),
            "expected a refusal or an absent directory, got: {out}"
        );
    }

    #[test]
    fn vim_history_is_unreadable() {
        // Two reasons, in the order they were found. A guest quitting vim on a
        // host with a ~/.viminfo got E138 and a prompt for ENTER — vim read the
        // file, then could not write the merged copy into a read-only home. And
        // the file holds registers, which hold whatever the host last yanked.
        //
        // Unlike `credentials_are_unreadable`, this one makes sure the file
        // exists. CI's runners have no ~/.viminfo, so reading only what is
        // really there would pass on CI whether or not it is covered — which is
        // exactly how the E138 bug got past CI in the first place. Removed
        // afterwards only if it was made here, so a host's own history is never
        // touched.
        let f = fixture("viminfo", true);
        let viminfo = PathBuf::from(std::env::var("HOME").unwrap()).join(".viminfo");
        let made_here = !viminfo.exists();
        if made_here {
            fs::write(&viminfo, "# ajar test viminfo\n").unwrap();
        }
        let (ok, out) = run(&f, &format!("cat {} 2>&1", viminfo.display()));
        if made_here {
            let _ = fs::remove_file(&viminfo);
        }
        assert!(
            !ok && out.contains("Operation not permitted"),
            "a guest could read the host's vim history: {out}"
        );
    }

    #[test]
    fn shell_history_is_unreadable() {
        // Commands as typed, tokens passed as arguments among them. Made to
        // exist first, as for vim: a runner with no history would pass
        // whether or not it is covered. Removed only if made here.
        let f = fixture("history", true);
        let history = PathBuf::from(std::env::var("HOME").unwrap()).join(".zsh_history");
        let made_here = !history.exists();
        if made_here {
            fs::write(&history, ": 0:0;export TOKEN=not-for-guests\n").unwrap();
        }
        let (ok, out) = run(&f, &format!("cat {} 2>&1", history.display()));
        if made_here {
            let _ = fs::remove_file(&history);
        }
        assert!(
            !ok && out.contains("Operation not permitted"),
            "a guest could read the host's shell history: {out}"
        );
    }

    #[test]
    fn the_ssh_agent_is_out_of_reach() {
        // Where launchd puts every login's agent, so this holds whether or not
        // SSH_AUTH_SOCK names it. A socket a guest made elsewhere in temp is the
        // control: it must connect, or a refusal would prove nothing about the
        // rule.
        let tag = std::process::id();
        let agent_dir = PathBuf::from(format!("/private/tmp/com.apple.launchd.ajar-test-{tag}"));
        let _ = fs::remove_dir_all(&agent_dir);
        fs::create_dir_all(&agent_dir).unwrap();
        let agent = agent_dir.join("Listeners");
        let control = PathBuf::from(format!("/private/tmp/ajar-test-control-{tag}.sock"));
        let f = fixture("ssh-agent", true);
        listening(&agent);
        listening(&control);
        let reach = |p: &Path| run(&f, &format!("nc -U -w1 {} </dev/null", p.display())).0;
        let (agent_reached, control_reached) = (reach(&agent), reach(&control));
        let _ = fs::remove_dir_all(&agent_dir);
        let _ = fs::remove_file(&control);
        assert!(
            control_reached,
            "the probe could not reach an ordinary socket, so it proves nothing"
        );
        assert!(!agent_reached, "a guest could connect to the ssh agent");
    }

    /// A listener that takes a connection and drops it, for `nc -U`.
    fn listening(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let _ = fs::remove_file(path);
        let listener = std::os::unix::net::UnixListener::bind(path).unwrap();
        std::thread::spawn(move || {
            for c in listener.incoming() {
                drop(c)
            }
        });
    }

    #[test]
    fn only_a_guests_own_sockets_answer() {
        // The host's: a multiplexer's, an editor's, a server's in the home
        // folder. A tmux asked for a window runs its command outside.
        let f = fixture("sockets", true);
        // Short, since a socket's path may be 104 bytes and no more.
        let temp = PathBuf::from(format!("/private/tmp/aj{}", std::process::id()));
        let home = f.outside.with_file_name("s.sock");
        let theirs = [
            temp.join("tmux-501/default"),
            temp.join("kitty-1"),
            temp.join("zellij-501/0.4/x"),
            temp.join("emacs501/server"),
            temp.join("nvim.me/a/nvim.1.0"),
            temp.join("vscode-ipc-1.sock"),
            temp.join("ssh-abc/agent.1"),
            temp.join("podman/api.sock"),
            // No name to know it by, but there before the session.
            temp.join("some-program/x.sock"),
            home,
        ];
        let database = temp.join(".s.PGSQL.5432");
        for path in theirs.iter().chain([&database]) {
            listening(path);
        }
        let f = Fixture {
            sandbox: Sandbox::build(&f.project, true),
            ..f
        };
        let own = [temp.join("dev.sock"), f.project.join("app.sock"), database];
        for path in &own[..2] {
            listening(path);
        }
        let reach = |p: &Path| run(&f, &format!("nc -U -w1 {} </dev/null", p.display())).0;
        let reached: Vec<_> = theirs.iter().filter(|p| reach(p)).collect();
        let kept: Vec<_> = own.iter().filter(|p| !reach(p)).collect();
        // Names are still looked up, which on a Mac is asked of a socket.
        let (named, said) = run(&f, "dscacheutil -q host -a name localhost");
        let _ = fs::remove_dir_all(&temp);
        assert!(reached.is_empty(), "a guest could connect to {reached:?}");
        assert!(kept.is_empty(), "a guest's own did not answer: {kept:?}");
        assert!(named && said.contains("127.0.0.1"), "{said}");
    }

    /// A shell in the sandbox on a terminal of its own, as the agent starts
    /// one, and what it printed for `script`.
    fn in_a_terminal(f: &Fixture, script: &str) -> String {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::Read;
        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        let (program, mut args) = f.sandbox.wrap("/bin/bash");
        Sandbox::for_tty(&mut args, pair.master.tty_name());
        let mut cmd = CommandBuilder::new(program);
        cmd.args(args);
        cmd.args(["--norc", "-i", "-c", script]);
        cmd.cwd(&f.project);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let printed = std::thread::spawn(move || {
            let mut out = Vec::new();
            let _ = reader.read_to_end(&mut out);
            String::from_utf8_lossy(&out).into_owned()
        });
        child.wait().unwrap();
        drop(pair.master);
        printed.join().unwrap()
    }

    #[test]
    fn a_shell_has_its_own_terminal_and_not_the_hosts() {
        use portable_pty::{native_pty_system, PtySize};
        // Somebody else's, as the host's other windows are to a guest.
        let host = native_pty_system().openpty(PtySize::default()).unwrap();
        let theirs = host.master.tty_name().unwrap();
        let theirs = theirs.display();
        let f = fixture("terminals", true);
        let out = in_a_terminal(
            &f,
            &format!(
                "echo to-own > $(tty); echo to-dev-tty > /dev/tty; stty size; \
                 sleep 30 & jobs; sleep 0.3; kill %1; wait 2>/dev/null; \
                 (echo planted > {theirs}) 2>/dev/null && echo WROTE; \
                 (exec 3< {theirs}) 2>/dev/null && echo READ; \
                 (stty -f {theirs} size) 2>/dev/null && echo ASKED; echo end"
            ),
        );
        for word in ["to-own", "to-dev-tty", "Running", "end"] {
            assert!(out.contains(word), "no {word:?} in {out:?}");
        }
        for word in ["WROTE", "READ", "ASKED"] {
            assert!(!out.contains(word), "{word} another terminal: {out:?}");
        }
    }

    #[test]
    fn the_hosts_programs_are_not_a_guests_to_stop() {
        let mut theirs = Command::new("/bin/sleep").arg("60").spawn().unwrap();
        let f = fixture("signals", true);
        let (_, out) = run(
            &f,
            &format!(
                "kill {} 2>&1; sleep 60 & kill $! && echo own-stopped",
                theirs.id()
            ),
        );
        let ended = theirs.try_wait().unwrap();
        let _ = theirs.kill();
        let _ = theirs.wait();
        assert!(ended.is_none(), "a guest ended a process of the host's");
        assert!(out.contains("own-stopped"), "{out}");
    }

    #[test]
    fn the_shared_folder_cannot_be_moved_away() {
        // It was, and a link put in its place: the agent, which is in no
        // sandbox, then read and wrote whatever the link led to.
        let f = fixture("moved", true);
        let away = format!("/private/tmp/ajar-moved-{}", std::process::id());
        let (_, out) = run(
            &f,
            &format!(
                "cd / && mv {0} {away} && ln -s {1} {0}",
                f.project.display(),
                f.outside.parent().unwrap().display()
            ),
        );
        assert!(!f.project.is_symlink(), "{out}");
        assert!(f.project.join("readme.md").exists(), "{out}");
        assert!(!Path::new(&away).exists());
        // What is in it is a guest's to move as ever.
        let (ok, out) = run(&f, "mkdir -p a/b && mv a c && mv readme.md c/b/ && ls c/b");
        assert!(ok && out.contains("readme.md"), "{out}");
    }

    #[test]
    fn the_hosts_own_programs_are_not_a_guests_to_replace() {
        let f = fixture("programs", true);
        let home = PathBuf::from(std::env::var("HOME").unwrap());
        // Stand-ins, in a home that has none; a host's own are left alone.
        let kept = [
            ".rustup/toolchains/ajar-test/bin/rustc",
            ".bun/bin/ajar-test",
            ".gradle/init.d/ajar-test.gradle",
        ];
        let made: Vec<PathBuf> = kept.iter().map(|k| home.join(k)).collect();
        let _ = fs::remove_file(home.join(".bun/bin/new"));
        for path in &made {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "the host's\n").unwrap();
        }
        let f = Fixture {
            sandbox: Sandbox::build(&f.project, true),
            ..f
        };
        let h = home.display();
        let mut script = String::new();
        for path in &made {
            script.push_str(&format!("echo planted > {};", path.display()));
        }
        script.push_str(&format!(
            "echo x > {h}/.bun/bin/new; mv {h}/.bun {h}/.npm-ajar-test; \
             mkdir -p {h}/.rustup/downloads && echo ok > {h}/.rustup/downloads/ajar-test && \
             mkdir -p {h}/.bun/install/cache/ajar-test && echo cache-writable"
        ));
        let (_, out) = run(&f, &script);
        let whole = made
            .iter()
            .all(|p| fs::read_to_string(p).is_ok_and(|t| t == "the host's\n"));
        let new = fs::remove_file(home.join(".bun/bin/new")).is_ok();
        for path in &made {
            let _ = fs::remove_file(path);
        }
        let _ = fs::remove_file(home.join(".rustup/downloads/ajar-test"));
        let _ = fs::remove_dir(home.join(".rustup/toolchains/ajar-test/bin"));
        let _ = fs::remove_dir(home.join(".rustup/toolchains/ajar-test"));
        let _ = fs::remove_dir(home.join(".bun/install/cache/ajar-test"));
        assert!(whole, "a guest replaced a program of the host's: {out}");
        assert!(!new, "a guest added one: {out}");
        assert!(out.contains("cache-writable"), "{out}");
        // And so the agent may trust one it finds there.
        assert!(!f.sandbox.may_be_written(&made[1]));
        assert!(f.sandbox.may_be_written(&home.join(".cache/bin/git")));
        assert!(f.sandbox.may_be_written(&f.project.join("bin/git")));
    }

    #[test]
    fn the_hosts_toolchains_still_build() {
        // The programs are the host's and out of reach; the work is not. What
        // of these the machine has: a package with a dependency of its own
        // beside it, so that each installs, builds and runs without a network.
        let f = fixture("toolchains", true);
        let there = |tool: &str| {
            let version = Command::new(tool).arg("--version").output();
            version.is_ok_and(|o| o.status.success())
        };
        for (tool, script) in [
            (
                "cargo",
                "export CARGO_HOME=$HOME/.cache/ajar/cargo && unset CARGO_TARGET_DIR && \
                 cargo init --name probe --vcs none -q rs && cd rs && \
                 echo 'fn main() { println!(\"built\"); }' > src/main.rs && cargo run -q --offline",
            ),
            (
                "bun",
                "unset BUN_INSTALL && mkdir -p bn/dep && cd bn && echo '{\"name\":\"dep\",\"main\":\"i.js\"}' > dep/package.json && \
                 echo 'module.exports = \"built\"' > dep/i.js && \
                 echo '{\"dependencies\":{\"dep\":\"file:./dep\"}}' > package.json && \
                 echo 'console.log(require(\"dep\"))' > a.js && bun install && \
                 bun build a.js --target=bun --outfile=out.js && bun out.js",
            ),
            (
                "deno",
                "echo 'console.log(\"built\" as string)' > d.ts && deno run --check d.ts",
            ),
        ] {
            if !there(tool) {
                continue;
            }
            let (ok, out) = run(&f, script);
            assert!(ok && out.contains("built"), "{tool}: {out}");
        }
    }

    #[test]
    fn a_credential_kept_elsewhere_and_linked_to_is_unreadable() {
        // As people who keep their dotfiles in a repository have it: the file
        // linked, or the folder it is in.
        let f = fixture("linked", true);
        let home = PathBuf::from(std::env::var("HOME").unwrap());
        let kept = f.outside.with_file_name("dotfiles");
        fs::create_dir_all(kept.join("azure")).unwrap();
        fs::write(kept.join("azure/token"), "linked-folder\n").unwrap();
        fs::write(kept.join("pgpass"), "linked-file\n").unwrap();
        fs::write(kept.join("hosts.yml"), "linked-inside\n").unwrap();
        fs::write(kept.join("vimrc"), "not a credential\n").unwrap();
        let (dir, file) = (home.join(".azure"), home.join(".pgpass"));
        let inside = home.join(".config/gh/ajar-test.yml");
        if dir.exists() || file.exists() {
            return; // a host's own, which a test has no business moving
        }
        fs::create_dir_all(inside.parent().unwrap()).unwrap();
        let _ = fs::remove_file(&inside);
        std::os::unix::fs::symlink(kept.join("azure"), &dir).unwrap();
        std::os::unix::fs::symlink(kept.join("pgpass"), &file).unwrap();
        std::os::unix::fs::symlink(kept.join("hosts.yml"), &inside).unwrap();
        let f = Fixture {
            sandbox: Sandbox::build(&f.project, true),
            ..f
        };
        let (_, out) = run(
            &f,
            &format!(
                "cat {0}/azure/token {0}/pgpass {0}/hosts.yml {1} {2}/token; cat {0}/vimrc",
                kept.display(),
                file.display(),
                dir.display()
            ),
        );
        for link in [&dir, &file, &inside] {
            let _ = fs::remove_file(link);
        }
        assert!(!out.contains("linked-"), "{out}");
        assert!(out.contains("not a credential"), "{out}");
    }

    #[test]
    fn nothing_is_asked_of_the_hosts_other_programs() {
        // `open`, an Apple event and the clipboard, by their rules: to try
        // them would open something on whoever runs this, or read what they
        // last copied.
        let f = fixture("asked", true);
        let profile = f.sandbox.profile.as_deref().unwrap();
        for rule in [
            "(deny lsopen)",
            "(deny appleevent-send)",
            "(global-name-prefix \"com.apple.pasteboard.\")",
            "(deny mach-priv-task-port)",
        ] {
            assert!(profile.contains(rule), "no {rule}");
        }
        assert!(
            f.sandbox.gaps().iter().any(|g| g.contains("environment")),
            "what cannot be refused is not said"
        );
    }

    #[test]
    fn the_docker_and_gpg_sockets_are_named() {
        // Not exercised end to end — that would mean making sockets in the
        // host's own ~/.docker and ~/.gnupg — so the rules are checked to be
        // there, in the form the agent socket's test shows Seatbelt honours.
        let f = fixture("named-sockets", true);
        let profile = f.sandbox.profile.as_deref().unwrap();
        for name in ["docker.sock", "S.gpg-agent", "S.gpg-agent.ssh"] {
            assert!(
                profile.contains(&format!("{name}\"))")),
                "no refusal for {name} in the profile"
            );
        }
    }

    #[test]
    fn the_home_directory_is_not_writable() {
        let f = fixture("home", true);
        let home = std::env::var("HOME").unwrap();
        let target = format!("{home}/ajar-sandbox-escape-check");
        let (_, out) = run(&f, &format!("echo x > {target}"));
        assert!(
            !Path::new(&target).exists(),
            "a guest wrote into the host's home directory: {out}"
        );
        let _ = fs::remove_file(&target);
    }

    #[test]
    fn toolchain_caches_stay_writable() {
        // Confining writes to the project alone breaks every build tool that
        // keeps a per-user cache, and a sandbox people switch off protects
        // nobody.
        let f = fixture("cache", true);
        let home = std::env::var("HOME").unwrap();
        let probe = format!("{home}/.cache/ajar-sandbox-probe");
        let (ok, out) = run(&f, &format!("mkdir -p {home}/.cache && echo x > {probe}"));
        assert!(ok, "a toolchain cache was not writable: {out}");
        let _ = fs::remove_file(&probe);
    }

    #[test]
    fn a_tool_can_create_a_cache_directory_it_has_not_used_before() {
        // The reason CACHE_DIRS lists roots rather than the subdirectories
        // inside them. A grant for a path that does not exist is silently
        // dropped, so granting `.npm/_npx` on a machine that has one proves
        // nothing about a machine that does not — there the guest cannot
        // create it either, and `npx` fails with EPERM and advice to chown a
        // directory that was never the problem.
        let f = fixture("fresh-cache", true);
        let home = std::env::var("HOME").unwrap();
        let fresh = format!("{home}/.cache/ajar-probe-{}", std::process::id());
        let (ok, out) = run(
            &f,
            &format!("mkdir -p {fresh}/nested && echo x > {fresh}/nested/f"),
        );
        assert!(
            ok,
            "a tool could not create a cache directory it had not used before: {out}"
        );
        let _ = fs::remove_dir_all(&fresh);
    }

    #[test]
    fn network_can_be_denied() {
        let f = fixture("nonet", false);
        assert!(
            f.sandbox.summary().contains("no network"),
            "{}",
            f.sandbox.summary()
        );
        let (ok, _) = run(&f, "nc -z -w1 1.1.1.1 80 2>/dev/null");
        assert!(!ok, "the network was reachable with network denied");
    }

    #[test]
    fn a_path_with_a_quote_cannot_break_the_profile() {
        // A folder named `foo"bar` would otherwise close the SBPL string and
        // turn the rest of the profile into something else entirely.
        let root = PathBuf::from(std::env::var("HOME").unwrap())
            .join(".ajar-sandbox-tests")
            .join("quote");
        let _ = fs::remove_dir_all(&root);
        let project = root.join("we\"ird");
        fs::create_dir_all(&project).unwrap();
        let project = project.canonicalize().unwrap();
        let sandbox = Sandbox::build(&project, true);
        assert!(sandbox.is_confined(), "{}", sandbox.summary());

        let f = Fixture {
            project: project.clone(),
            outside: root.join("outside.txt"),
            sandbox,
        };
        let (ok, out) = run(&f, "echo fine > ok.txt && cat ok.txt");
        assert!(ok && out.contains("fine"), "{out}");
    }
}
