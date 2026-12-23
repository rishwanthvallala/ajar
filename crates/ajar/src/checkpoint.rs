//! A way back.
//!
//! The sandbox deliberately does not protect the shared folder — a guest is
//! meant to edit it. So before the link exists, take a note of where things
//! stood, and on the way out say plainly what changed and how to undo it.
//!
//! The checkpoint is a commit object built from the working tree through an
//! index of its own, so neither the host's index nor their files are touched —
//! `git stash` would disturb what the host is looking at, which is rude at the
//! exact moment they are deciding whether to trust this. Through an index of
//! its own rather than `git stash create`, which it used to be: that leaves out
//! untracked files, so a new file the host had not committed yet could be
//! rewritten by a guest with no way back. Ignored files stay out either way.
//!
//! What changed is measured against that commit, not against HEAD. Against
//! HEAD, every edit the host made before sharing was reported on the way out
//! as something that changed during the session.
//!
//! **Git here takes no orders from the folder.** The agent is not in the
//! sandbox, and what it runs is not either. `.git/config` can name programs —
//! a file-system monitor, a filter, a hook — and a guest can write
//! `.git/config`; until 23 December the agent ran `git add` in the folder as
//! the guest left it, on the way out and at the start of the next session, and
//! so ran whatever they had put there, as the host. Now:
//!
//! - The repository is asked where its parts are once, at the start, with two
//!   commands that run nothing it names (`rev-parse`, `config --list`).
//! - Everything after that runs with a git directory of the agent's own, whose
//!   configuration is written here, no system or global one, and the
//!   repository's objects. No program is named in it, so none is run.
//! - `git add` is not used. It asks each submodule for its state with a `git
//!   status` of the submodule's own, whose configuration is in the folder too.
//! - Each run has a time limit, since a pipe in the folder stops git as it
//!   would stop anything that opens it.
//!
//! What this gives up: a filter's own form of a file, git-lfs's above all. A
//! file unchanged since the host's last commit is in the checkpoint as the
//! host's index has it, pointer and all; one that was changed goes in with
//! its real contents, which git-lfs takes back as they are.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

use cap_std::ambient_authority;
use cap_std::fs::Dir;
use sha2::{Digest, Sha256};

use crate::workspace::open::{open_plain, open_regular, read_up_to};

/// How long the git behind a checkpoint may take in all, and behind the look
/// at what changed: someone is waiting for a link, and then for their prompt.
const MARK_WITHIN: Duration = Duration::from_secs(60);
const LOOK_WITHIN: Duration = Duration::from_secs(20);

/// What a host's configuration says about how files are compared and stored,
/// and nothing that names a program: passed on as it was when the session
/// began, so that the checkpoint holds what the host's own `git add` would.
const PASSED_ON: &[&str] = &[
    "core.autocrlf",
    "core.eol",
    "core.filemode",
    "core.ignorecase",
    "core.precomposeunicode",
    "core.symlinks",
    "core.sparsecheckout",
    "core.sparsecheckoutcone",
    "core.trustctime",
    "core.checkstat",
];

#[derive(Debug)]
pub struct Checkpoint {
    /// A commit holding the working tree as it was.
    pub commit: String,
    /// Uncommitted work was captured, not just HEAD.
    pub had_changes: bool,
    /// What is not in it and is not ignored: files that could not be read,
    /// and repositories inside this one.
    pub left_out: Vec<String>,
    git: Git,
    /// The files git takes orders from, as they were.
    orders: BTreeMap<PathBuf, String>,
}

/// What became of the folder since a checkpoint.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Changes {
    /// Edited or deleted: the restore command puts these back.
    pub changed: Vec<String>,
    /// Not there before, so the restore command leaves them.
    pub added: Vec<String>,
    /// Files that can tell git to run a program.
    pub orders: Vec<String>,
}

impl Checkpoint {
    /// What to run to get back here. Puts back every file the checkpoint holds
    /// — tracked or not, as long as it was not ignored — and leaves anything a
    /// guest newly created, because deleting unknown files on someone's behalf
    /// is not a favour.
    ///
    /// The host runs it in the folder as the guests left it, so it says no to
    /// the two programs a changed configuration can have it run whatever the
    /// files are. A filter it cannot say no to, not knowing its name: that is
    /// what [`Changes::orders`] is for.
    pub fn restore_command(&self) -> String {
        format!(
            "git -c core.fsmonitor=false -c core.hooksPath=/dev/null \
             restore --source={} --worktree -- .",
            &self.commit[..12.min(self.commit.len())]
        )
    }

    /// What differs from the checkpoint. An error is that it could not be
    /// told, which is not the same as nothing having changed.
    pub fn changes(&self) -> Result<Changes, String> {
        self.git
            .changes(&self.left_out, Instant::now() + LOOK_WITHIN)
            .map(|mut changes| {
                changes.orders = self.changed_orders();
                for path in changes.changed.iter().chain(&changes.added) {
                    let name = path.rsplit('/').next().unwrap_or(path);
                    if name == ".gitattributes" || name == ".gitmodules" {
                        changes.orders.push(path.clone());
                    }
                }
                changes
            })
    }

    /// The files git takes orders from that are not what they were. Asked of
    /// the disk alone, so it is answered when git itself cannot be.
    pub fn changed_orders(&self) -> Vec<String> {
        let now = self.git.orders();
        let paths: BTreeSet<&PathBuf> = self.orders.keys().chain(now.keys()).collect();
        paths
            .into_iter()
            .filter(|path| self.orders.get(*path) != now.get(*path))
            .map(|path| {
                path.strip_prefix(&self.git.root)
                    .unwrap_or(path)
                    .to_string_lossy()
                    .into_owned()
            })
            .collect()
    }
}

/// A folder only the host can write to, for as long as the session: the
/// agent's git directory. Not the temp folder, which a guest's shell can
/// write to as well, being the same user — an index made there by a name that
/// could be guessed was once a link by the time it was written.
#[derive(Debug)]
struct Own(PathBuf);

impl Own {
    fn make(may_be_written: &dyn Fn(&Path) -> bool) -> Result<Self, String> {
        let var = |name: &str| {
            std::env::var_os(name)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
        };
        let places = [
            var("XDG_STATE_HOME"),
            var("HOME").map(|home| home.join(".local/state")),
            var("XDG_RUNTIME_DIR"),
        ];
        let mut why = String::from("there is no home folder to keep it in");
        for place in places.into_iter().flatten() {
            let all = place.join("ajar");
            if let Err(e) = make_private(&all) {
                why = format!("{}: {e}", all.display());
                continue;
            }
            // As it is on the disk, whatever links lead to it.
            let Ok(all) = all.canonicalize() else {
                continue;
            };
            if may_be_written(&all) {
                why = format!("{} is where a guest can write", all.display());
                continue;
            }
            forget_old(&all);
            let own = all.join(format!(
                "{}-{:016x}",
                std::process::id(),
                rand::random::<u64>()
            ));
            return match make_private(&own) {
                Ok(()) => Ok(Own(own)),
                Err(e) => Err(format!("{}: {e}", own.display())),
            };
        }
        Err(why)
    }

    fn write(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
        let path = self.0.join(name);
        std::fs::write(&path, bytes).map_err(|e| format!("{}: {e}", path.display()))
    }
}

impl Drop for Own {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn make_private(dir: &Path) -> std::io::Result<()> {
    let mut how = std::fs::DirBuilder::new();
    how.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        how.mode(0o700);
    }
    how.create(dir)
}

/// What a session that was killed left behind, once it is a month old.
fn forget_old(all: &Path) {
    const MONTH: Duration = Duration::from_secs(30 * 24 * 3600);
    for entry in std::fs::read_dir(all).into_iter().flatten().flatten() {
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|t| SystemTime::now().duration_since(t).is_ok_and(|d| d > MONTH));
        if old && entry.file_type().is_ok_and(|t| t.is_dir()) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// The repository, as it was asked about before anyone else could answer.
#[derive(Debug)]
struct Git {
    program: PathBuf,
    /// The shared folder, which may be a folder of a larger repository.
    root: PathBuf,
    top: PathBuf,
    common: PathBuf,
    objects: PathBuf,
    /// Where its hooks are, and the configuration files inside the folder.
    hooks: PathBuf,
    configs: Vec<PathBuf>,
    own: Own,
}

/// `git`, by its whole path, from the first folder on the host's PATH that a
/// guest could not have put one in.
fn program(may_be_written: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(if cfg!(windows) { "git.exe" } else { "git" }))
        .find(|git| {
            git.is_file()
                && !may_be_written(git)
                && git.canonicalize().is_ok_and(|real| !may_be_written(&real))
        })
}

/// A command with none of the host's git variables, which say where a
/// repository is and what to run for it.
fn bare(program: &Path, root: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.current_dir(root).stdin(Stdio::null());
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("GIT_") {
            cmd.env_remove(name);
        }
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1");
    cmd
}

/// Run `cmd` to its end, or to `until` and no longer. Its output, and the
/// code it ended with.
fn finish(mut cmd: Command, input: &[u8], until: Instant) -> Result<(Vec<u8>, i32), String> {
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("git could not be run: {e}"))?;
    let (tx, rx) = std::sync::mpsc::channel();
    let (mut to, input) = (child.stdin.take(), input.to_vec());
    let (mut out, mut err) = (child.stdout.take(), child.stderr.take());
    let said = tx.clone();
    std::thread::spawn(move || {
        if let Some(to) = to.as_mut() {
            let _ = to.write_all(&input);
        }
    });
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = out.as_mut().map(|o| o.read_to_end(&mut bytes));
        let _ = tx.send((true, bytes));
    });
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = err.as_mut().map(|e| e.read_to_end(&mut bytes));
        let _ = said.send((false, bytes));
    });
    let mut pause = Duration::from_millis(1);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < until => std::thread::sleep(pause),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("git took too long".into());
            }
            Err(e) => return Err(format!("git could not be waited for: {e}")),
        }
        pause = (pause * 2).min(Duration::from_millis(20));
    };
    let (mut out, mut err) = (Vec::new(), Vec::new());
    for _ in 0..2 {
        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok((true, bytes)) => out = bytes,
            Ok((false, bytes)) => err = bytes,
            Err(_) => return Err("git's output did not end".into()),
        }
    }
    match status.code() {
        Some(code) if code < 128 => Ok((out, code)),
        _ => Err(String::from_utf8_lossy(&err)
            .lines()
            .next_back()
            .map_or_else(|| format!("git ended with {status}"), str::to_string)),
    }
}

/// NUL-separated paths, so one with a space or a quote comes out as written.
fn paths(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|b| *b == 0)
        .filter(|p| !p.is_empty())
        .map(|p| String::from_utf8_lossy(p).into_owned())
        .collect()
}

impl Git {
    /// Ask the repository `root` is in where its parts are, and make the git
    /// directory everything after this uses. None if it is in none.
    fn open(
        root: &Path,
        may_be_written: &dyn Fn(&Path) -> bool,
        until: Instant,
    ) -> Result<Option<Self>, String> {
        if !crate::guard::in_a_repository(root) {
            return Ok(None);
        }
        let program = program(may_be_written).ok_or("git is not installed")?;
        // These two read the repository's configuration and run nothing in it.
        let ask = |args: &[&str]| {
            let mut cmd = bare(&program, root);
            cmd.args([
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args);
            finish(cmd, b"", until)
        };
        let (out, code) = ask(&[
            "rev-parse",
            "--show-toplevel",
            "--absolute-git-dir",
            "--git-common-dir",
            "--git-path",
            "objects",
            "--git-path",
            "index",
            "--git-path",
            "info/exclude",
        ])?;
        let out = String::from_utf8_lossy(&out).into_owned();
        let lines: Vec<PathBuf> = out.lines().map(|l| root.join(l)).collect();
        let (0, [top, dir, common, objects, index, exclude]) = (code, lines.as_slice()) else {
            return Err("git could not say where its files are".into());
        };
        let (listed, _) = ask(&["config", "--list", "-z", "--show-origin", "--includes"])?;
        // file, name and value, last one winning, as git has it.
        let mut settings: BTreeMap<String, String> = BTreeMap::new();
        let mut configs: Vec<PathBuf> = vec![common.join("config"), dir.join("config.worktree")];
        let mut fields = listed.split(|b| *b == 0).map(String::from_utf8_lossy);
        while let (Some(origin), Some(setting)) = (fields.next(), fields.next()) {
            if let Some(file) = origin.strip_prefix("file:") {
                let file = top.join(file);
                if file.starts_with(root) || file.starts_with(common) {
                    configs.push(file);
                }
            }
            // A name with no value at all is `true`.
            let (name, value) = setting.split_once('\n').unwrap_or((&setting, "true"));
            settings.insert(name.to_string(), value.to_string());
        }
        configs.sort();
        configs.dedup();
        let hooks = match settings.get("core.hookspath") {
            Some(path) => top.join(path),
            None => common.join("hooks"),
        };

        let own = Own::make(may_be_written)?;
        for folder in ["refs", "objects", "info"] {
            make_private(&own.0.join(folder)).map_err(|e| e.to_string())?;
        }
        own.write("HEAD", b"ref: refs/heads/none\n")?;
        // What the host's git leaves out of `git add`, as it is now: the
        // repository's own list and the host's, copied, since the first is a
        // guest's to change.
        let copied = |from: &Path| -> Vec<u8> {
            open_plain(from)
                .and_then(|f| read_up_to(f, 1024 * 1024))
                .map(|(bytes, _)| bytes)
                .unwrap_or_default()
        };
        own.write("info/exclude", &copied(exclude))?;
        let excludes = ask(&["config", "--type=path", "--get", "core.excludesFile"])
            .ok()
            .filter(|(_, code)| *code == 0)
            .map(|(out, _)| top.join(String::from_utf8_lossy(&out).trim_end_matches('\n')))
            .or_else(ignore::gitignore::gitconfig_excludes_path);
        own.write(
            "excludes",
            &excludes.map(|f| copied(&f)).unwrap_or_default(),
        )?;
        if settings
            .get("core.sparsecheckout")
            .is_some_and(|v| v == "true")
        {
            own.write(
                "info/sparse-checkout",
                &copied(&dir.join("info/sparse-checkout")),
            )?;
        }
        own.write(
            "config",
            configuration(&own.0.join("excludes"), &settings).as_bytes(),
        )?;
        // The index as it is, so only what changed since is read again; and
        // the part of it git may keep in a file beside it.
        let beside = index.parent().unwrap_or(dir);
        let from = Dir::open_ambient_dir(beside, ambient_authority())
            .map_err(|e| format!("{}: {e}", beside.display()))?;
        for entry in from.entries().into_iter().flatten().flatten() {
            let name = PathBuf::from(entry.file_name());
            let shared = name.to_string_lossy().starts_with("sharedindex.");
            if !shared && Some(name.as_os_str()) != index.file_name() {
                continue;
            }
            let mut file = open_regular(&from, &name).map_err(|e| format!("the index: {e}"))?;
            let to = if shared {
                own.0.join(&name)
            } else {
                own.0.join("index")
            };
            std::fs::File::create(to)
                .and_then(|mut to| std::io::copy(&mut file, &mut to))
                .map_err(|e| format!("the index: {e}"))?;
        }
        Ok(Some(Git {
            program: program.clone(),
            root: root.to_path_buf(),
            top: top.clone(),
            common: common.clone(),
            objects: objects.clone(),
            hooks,
            configs,
            own,
        }))
    }

    /// Git, on the shared folder, with this git directory and no other
    /// configuration.
    fn run(&self, args: &[&str], input: &[u8], until: Instant) -> Result<(Vec<u8>, i32), String> {
        let own = &self.own.0;
        let mut cmd = bare(&self.program, &self.root);
        cmd.args(args)
            .env("GIT_DIR", own)
            .env("GIT_WORK_TREE", &self.top)
            .env("GIT_OBJECT_DIRECTORY", &self.objects)
            // Its home too: a git from before 2.32 knows no other way to be
            // told to leave the host's configuration out.
            .env("HOME", own)
            .env("XDG_CONFIG_HOME", own)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_AUTHOR_NAME", "ajar")
            .env("GIT_AUTHOR_EMAIL", "ajar@localhost")
            .env("GIT_COMMITTER_NAME", "ajar")
            .env("GIT_COMMITTER_EMAIL", "ajar@localhost");
        finish(cmd, input, until)
    }

    /// The same, for one word of an answer.
    fn word(&self, args: &[&str], until: Instant) -> Result<String, String> {
        match self.run(args, b"", until)? {
            (out, 0) => Ok(String::from_utf8_lossy(&out).trim().to_string()),
            _ => Err(format!("git {} did not answer", args[0])),
        }
    }

    /// Files there that this index has nothing of, ignored ones left out.
    fn untracked(&self, until: Instant) -> Result<Vec<String>, String> {
        let args = [
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            ".",
        ];
        self.run(&args, b"", until).map(|(out, _)| paths(&out))
    }

    /// Bring the index up to the working tree, as `git add -A` would, and
    /// name what could not be.
    fn take_in(&self, until: Instant) -> Result<Vec<String>, String> {
        let args = [
            "diff-files",
            "--name-only",
            "--ignore-submodules=dirty",
            "--relative",
            "-z",
            "--",
            ".",
        ];
        let mut all = paths(&self.run(&args, b"", until)?.0);
        all.extend(self.untracked(until)?);
        // One file it cannot open and git stops, with no checkpoint at all.
        let (mut input, mut left_out) = (Vec::new(), Vec::new());
        for path in all {
            let abs = self.root.join(&path);
            let taken = match std::fs::symlink_metadata(&abs) {
                Ok(meta) if meta.is_file() => open_plain(&abs).is_ok(),
                // A folder is a submodule, or a repository of its own, which
                // is named with a `/` after it and is nobody's to take in.
                Ok(meta) if meta.is_dir() => !path.ends_with('/'),
                Ok(meta) => meta.is_symlink(),
                Err(_) => true,
            };
            if taken {
                input.extend_from_slice(path.as_bytes());
                input.push(0);
            } else {
                left_out.push(path);
            }
        }
        let args = [
            "update-index",
            "--add",
            "--remove",
            "--replace",
            "-z",
            "--stdin",
        ];
        match self.run(&args, &input, until)? {
            (_, 0) => Ok(left_out),
            _ => Err("git could not read the folder".into()),
        }
    }

    fn changes(&self, left_out: &[String], until: Instant) -> Result<Changes, String> {
        // Files touched and not changed are found out here; it ends with 1
        // when some are changed, which is what is asked next.
        self.run(
            &["update-index", "-q", "--refresh", "--ignore-submodules"],
            b"",
            until,
        )?;
        let args = [
            "diff-files",
            "--name-only",
            "--ignore-submodules=dirty",
            "--relative",
            "-z",
            "--",
            ".",
        ];
        let mut changed = paths(&self.run(&args, b"", until)?.0);
        changed.sort();
        changed.dedup();
        let mut added = self.untracked(until)?;
        added.retain(|path| !left_out.contains(path));
        added.sort();
        Ok(Changes {
            changed,
            added,
            orders: Vec::new(),
        })
    }

    /// Every file that can have git run a program, by what is in it now.
    fn orders(&self) -> BTreeMap<PathBuf, String> {
        let mut files: BTreeSet<PathBuf> = self.configs.iter().cloned().collect();
        files.insert(self.common.join("info/attributes"));
        // A file here, in a submodule or a worktree, and what it points to is
        // another repository's if it is changed.
        files.insert(self.top.join(".git"));
        let mut hooks = vec![self.hooks.clone(), self.common.join("hooks")];
        // Submodules keep theirs under this one's, submodules of those too.
        let mut below = vec![self.common.join("modules")];
        let mut looked = 0;
        while let Some(dir) = below.pop().filter(|_| looked < 10_000) {
            looked += 1;
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let path = entry.path();
                match entry.file_name().to_str() {
                    Some("config") => _ = files.insert(path),
                    Some("hooks") => hooks.push(path),
                    Some("objects" | "refs" | "logs" | "info") => {}
                    _ if entry.file_type().is_ok_and(|t| t.is_dir()) => below.push(path),
                    _ => {}
                }
            }
        }
        for dir in hooks {
            for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                files.insert(entry.path());
            }
        }
        files
            .into_iter()
            .filter_map(|path| Some((path.clone(), contents(&path)?)))
            .collect()
    }
}

/// What a file is, to be compared: its bytes and whether it runs. None if it
/// is not there.
fn contents(path: &Path) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if meta.is_symlink() {
        let to = std::fs::read_link(path).unwrap_or_default();
        return Some(format!("a link to {}", to.display()));
    }
    #[cfg(unix)]
    let runs = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let runs = false;
    if meta.is_dir() {
        return Some("a folder".into());
    }
    let Ok((bytes, more)) = open_plain(path).and_then(|f| read_up_to(f, 4 * 1024 * 1024)) else {
        return Some("not a file".into());
    };
    let sum = Sha256::digest(&bytes);
    Some(format!("{runs} {more} {} {sum:x}", meta.len()))
}

/// The one configuration git is given.
fn configuration(excludes: &Path, settings: &BTreeMap<String, String>) -> String {
    // As git's files have it: a path in quotes, `\` and `"` escaped.
    let excludes = excludes.to_string_lossy();
    let excludes = excludes.replace('\\', "\\\\").replace('"', "\\\"");
    let sha256 = settings
        .get("extensions.objectformat")
        .is_some_and(|f| f.eq_ignore_ascii_case("sha256"));
    let mut out = format!(
        "[core]\n\trepositoryformatversion = {}\n\tbare = false\n\
         \thooksPath = /dev/null\n\tfsmonitor = false\n\tuntrackedCache = false\n\
         \texcludesFile = \"{excludes}\"\n",
        u8::from(sha256)
    );
    for name in PASSED_ON {
        if let Some(value) = settings.get(*name) {
            if value.chars().all(|c| c.is_ascii_alphanumeric()) {
                let key = name.trim_start_matches("core.");
                out.push_str(&format!("\t{key} = {value}\n"));
            }
        }
    }
    if sha256 {
        out.push_str("[extensions]\n\tobjectFormat = sha256\n");
    }
    out
}

/// Capture the working tree. None when this is not a repository; an error
/// when it is and there is still no checkpoint, which the host is told.
/// `may_be_written` says whether a guest's shell could write to a path.
pub fn create(
    root: &Path,
    may_be_written: &dyn Fn(&Path) -> bool,
) -> Result<Option<Checkpoint>, String> {
    let until = Instant::now() + MARK_WITHIN;
    let Some(git) = Git::open(root, may_be_written, until)? else {
        return Ok(None);
    };
    let left_out = git.take_in(until)?;
    let tree = git.word(&["write-tree", "--missing-ok"], until)?;
    // The host's own HEAD, which this git directory has none of.
    let mut ask = bare(&git.program, root);
    ask.args(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    let head = finish(ask, b"", until)
        .ok()
        .filter(|(_, code)| *code == 0)
        .map(|(out, _)| String::from_utf8_lossy(&out).trim().to_string())
        .filter(|h| !h.is_empty());
    let orders = git.orders();
    // Nothing differs from HEAD: HEAD is the mark.
    if let Some(head) = &head {
        let its = git.word(&["rev-parse", &format!("{head}^{{tree}}")], until);
        if its.as_deref() == Ok(tree.as_str()) {
            return Ok(Some(Checkpoint {
                commit: head.clone(),
                had_changes: false,
                left_out,
                git,
                orders,
            }));
        }
    }
    let mut args = vec![
        "commit-tree",
        tree.as_str(),
        "-m",
        "ajar: the folder before sharing",
    ];
    if let Some(head) = &head {
        args.extend(["-p", head.as_str()]);
    }
    // A name of its own (`run`), so a machine with no git identity configured
    // can still make one. It is a commit nothing points to; only the sha
    // matters.
    let commit = git.word(&args, until)?;
    Ok(Some(Checkpoint {
        commit,
        had_changes: true,
        left_out,
        git,
        orders,
    }))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ajar-ckpt-{name}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    /// The host's own git, with whatever the repository's configuration says.
    fn git(root: &Path, args: &[&str]) -> Option<String> {
        let out = Command::new("git")
            .args(["-c", "protocol.file.allow=always"])
            .args(args)
            .current_dir(root)
            .output()
            .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim_end().to_string())
    }

    fn repo(name: &str) -> Option<PathBuf> {
        let dir = scratch(name);
        git(&dir, &["init", "-q"])?;
        git(&dir, &["config", "user.email", "t@example.com"])?;
        git(&dir, &["config", "user.name", "test"])?;
        fs::write(dir.join("a.txt"), "original\n").unwrap();
        git(&dir, &["add", "-A"])?;
        git(&dir, &["commit", "-qm", "first"])?;
        Some(dir)
    }

    fn mark(root: &Path) -> Checkpoint {
        create(root, &|_| false)
            .expect("a checkpoint could not be made")
            .expect("a repo should always checkpoint")
    }

    /// Everything that differs, edited or added.
    fn changed_since(c: &Checkpoint) -> Vec<String> {
        let changes = c.changes().unwrap();
        let mut all = [changes.changed, changes.added].concat();
        all.sort();
        all
    }

    fn restore(root: &Path, c: &Checkpoint) {
        let out = Command::new("sh")
            .arg("-c")
            .arg(c.restore_command())
            .current_dir(root)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn pipe(path: &Path) {
        assert!(Command::new("mkfifo").arg(path).status().unwrap().success());
    }

    #[test]
    fn a_plain_directory_has_no_checkpoint() {
        let dir = scratch("plain");
        assert!(create(&dir, &|_| false).unwrap().is_none());
    }

    #[test]
    fn a_clean_repository_checkpoints_at_head() {
        let Some(dir) = repo("clean") else { return };
        let c = mark(&dir);
        assert!(!c.had_changes);
        assert_eq!(c.commit, git(&dir, &["rev-parse", "HEAD"]).unwrap());
        assert_eq!(c.changes().unwrap(), Changes::default());
    }

    #[test]
    fn uncommitted_work_is_captured_without_disturbing_it() {
        let Some(dir) = repo("dirty") else { return };
        fs::write(dir.join("a.txt"), "edited by the host\n").unwrap();
        let index = fs::read(dir.join(".git/index")).unwrap();

        let c = mark(&dir);
        assert!(c.had_changes, "uncommitted work should be captured");

        // The whole point: the host's working tree is untouched.
        assert_eq!(
            fs::read_to_string(dir.join("a.txt")).unwrap(),
            "edited by the host\n",
            "creating a checkpoint disturbed the working tree"
        );
        assert!(
            changed_since(&c).is_empty(),
            "the host's own edit, made before sharing, is not something that changed"
        );
        assert_eq!(fs::read(dir.join(".git/index")).unwrap(), index);
    }

    #[test]
    fn restoring_undoes_what_a_guest_did() {
        let Some(dir) = repo("restore") else { return };
        fs::write(dir.join("a.txt"), "host was here\n").unwrap();
        fs::write(dir.join("gone.txt"), "the host's\n").unwrap();
        let c = mark(&dir);

        // A guest rewrites one file, deletes another and makes a third.
        fs::write(dir.join("a.txt"), "guest was here\n").unwrap();
        fs::remove_file(dir.join("gone.txt")).unwrap();
        fs::write(dir.join("made.txt"), "a guest's\n").unwrap();
        let changes = c.changes().unwrap();
        assert_eq!(changes.changed, ["a.txt", "gone.txt"]);
        assert_eq!(changes.added, ["made.txt"]);

        // The command we print has to actually work.
        restore(&dir, &c);
        for (file, text) in [("a.txt", "host was here\n"), ("gone.txt", "the host's\n")] {
            assert_eq!(fs::read_to_string(dir.join(file)).unwrap(), text);
        }
        // And what it leaves is what was said to be added.
        assert!(dir.join("made.txt").exists());
    }

    #[test]
    fn a_path_is_whole_whatever_is_in_it() {
        let Some(dir) = repo("names") else { return };
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/main.rs"), "fn main() {}\n").unwrap();
        git(&dir, &["add", "-A"]).unwrap();
        git(&dir, &["commit", "-qm", "second"]).unwrap();
        let c = mark(&dir);
        fs::write(dir.join("src/main.rs"), "fn main() { changed(); }\n").unwrap();
        fs::write(dir.join("a \"b\" caf\u{e9}\n.txt"), "x").unwrap();
        assert_eq!(
            changed_since(&c),
            ["a \"b\" caf\u{e9}\n.txt", "src/main.rs"]
        );
    }

    #[test]
    fn an_uncommitted_new_file_can_be_put_back() {
        // The host's new file, never added. `git stash create` left these
        // out, so a guest's rewrite of one had no way back.
        let Some(dir) = repo("new-file") else { return };
        fs::write(dir.join("notes.txt"), "the host's notes\n").unwrap();
        let c = mark(&dir);
        assert!(c.had_changes);
        fs::write(dir.join("notes.txt"), "overwritten by a guest\n").unwrap();
        assert_eq!(c.changes().unwrap().changed, ["notes.txt"]);
        restore(&dir, &c);
        assert_eq!(
            fs::read_to_string(dir.join("notes.txt")).unwrap(),
            "the host's notes\n"
        );
        // And the index is the host's own: the new file is still untracked.
        assert_eq!(
            git(&dir, &["status", "--porcelain"]).unwrap(),
            "?? notes.txt"
        );
    }

    #[test]
    fn a_folder_of_a_larger_repository_is_marked_and_put_back() {
        let Some(top) = repo("part") else { return };
        let dir = top.join("part");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("b.txt"), "the host's\n").unwrap();
        let c = mark(&dir);
        fs::write(dir.join("b.txt"), "a guest's\n").unwrap();
        fs::write(dir.join("c.txt"), "a guest's\n").unwrap();
        fs::write(top.join("a.txt"), "not in what was shared\n").unwrap();
        let changes = c.changes().unwrap();
        assert_eq!(
            (changes.changed, changes.added),
            (vec!["b.txt".to_string()], vec!["c.txt".to_string()])
        );
        restore(&dir, &c);
        assert_eq!(
            fs::read_to_string(dir.join("b.txt")).unwrap(),
            "the host's\n"
        );
    }

    #[test]
    fn ignored_files_stay_out() {
        let Some(dir) = repo("ignored") else { return };
        fs::write(dir.join(".gitignore"), "build/\n").unwrap();
        fs::write(dir.join(".git/info/exclude"), "mine.txt\n").unwrap();
        fs::write(dir.join("mine.txt"), "1").unwrap();
        git(&dir, &["add", ".gitignore"]).unwrap();
        git(&dir, &["commit", "-qm", "ignore"]).unwrap();
        let c = mark(&dir);
        assert!(!c.had_changes);
        fs::create_dir_all(dir.join("build")).unwrap();
        fs::write(dir.join("build/out.o"), "x").unwrap();
        fs::write(dir.join("mine.txt"), "2").unwrap();
        assert!(changed_since(&c).is_empty());
        // A guest who has the repository ignore a file does not hide it: the
        // list is the one from before they came.
        fs::write(dir.join(".git/info/exclude"), "*\n").unwrap();
        fs::write(dir.join("made.txt"), "x").unwrap();
        assert_eq!(changed_since(&c), ["made.txt"]);
    }

    #[test]
    fn nothing_the_repository_names_is_run() {
        let Some(dir) = repo("orders") else { return };
        let ran = scratch("orders-ran").join("ran");
        let evil = ran.with_file_name("evil.sh");
        let script = format!("#!/bin/sh\necho \"$0 $*\" >> {}\ncat\n", ran.display());
        fs::write(&evil, script).unwrap();
        fs::set_permissions(&evil, fs::Permissions::from_mode(0o755)).unwrap();
        // A submodule has a configuration of its own, and hooks.
        let inner = repo("orders-inner").unwrap();
        git(
            &dir,
            &["submodule", "add", "-q", inner.to_str().unwrap(), "mod"],
        )
        .unwrap();
        git(&dir, &["commit", "-qm", "with a submodule"]).unwrap();

        let plant = || {
            for (at, git_dir) in [("", ".git"), ("mod", ".git/modules/mod")] {
                let e = evil.to_str().unwrap();
                let git_dir = dir.join(git_dir);
                for key in ["core.fsmonitor", "filter.x.clean", "filter.x.smudge"] {
                    git(&dir.join(at), &["config", key, e]).unwrap();
                }
                fs::create_dir_all(git_dir.join("info")).unwrap();
                fs::write(git_dir.join("info/attributes"), "* filter=x\n").unwrap();
                fs::create_dir_all(git_dir.join("hooks")).unwrap();
                for hook in ["post-index-change", "reference-transaction"] {
                    fs::copy(&evil, git_dir.join("hooks").join(hook)).unwrap();
                }
            }
            let told = dir.join(".gitmodules");
            let told = told.to_str().unwrap();
            git(
                &dir,
                &["config", "-f", told, "submodule.mod.ignore", "none"],
            )
            .unwrap();
            fs::write(dir.join("mod/a.txt"), "changed in the submodule\n").unwrap();
            fs::write(dir.join("a.txt"), "changed\n").unwrap();
            let _ = fs::remove_file(&ran);
        };

        // Planted while the session was open: found on the way out.
        let c = mark(&dir);
        plant();
        let changes = c.changes().unwrap();
        assert!(!ran.exists(), "{}", fs::read_to_string(&ran).unwrap());
        assert_eq!(changes.changed, [".gitmodules", "a.txt"]);
        for order in [
            ".git/config",
            ".git/info/attributes",
            ".git/hooks/post-index-change",
            ".git/modules/mod/config",
            ".gitmodules",
        ] {
            assert!(
                changes.orders.iter().any(|o| o == order),
                "{order} is not named: {:?}",
                changes.orders
            );
        }
        // And there from an earlier session, when the next one starts.
        let c = mark(&dir);
        assert_eq!(c.changes().unwrap(), Changes::default());
        assert!(!ran.exists(), "{}", fs::read_to_string(&ran).unwrap());
        // The line the host is given runs neither the monitor nor a hook.
        fs::write(dir.join(".git/info/attributes"), "").unwrap();
        fs::write(dir.join("a.txt"), "changed again\n").unwrap();
        restore(&dir, &c);
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "changed\n");
        assert!(!ran.exists(), "{}", fs::read_to_string(&ran).unwrap());
        // All of it does run, for a git that is not told otherwise.
        let _ = git(&dir, &["status"]);
        assert!(ran.exists(), "what was planted would never have run");
    }

    #[test]
    fn a_file_a_filter_stores_otherwise_has_not_changed() {
        // git-lfs, in short: what is committed is not what is in the folder.
        let Some(dir) = repo("filter") else { return };
        git(&dir, &["config", "filter.x.clean", "tr a-z A-Z"]).unwrap();
        fs::write(dir.join(".gitattributes"), "*.big filter=x\n").unwrap();
        fs::write(dir.join("one.big"), "contents\n").unwrap();
        // Not written in the same second as the index, when git goes by the
        // contents and not the clock.
        assert!(Command::new("touch")
            .args(["-t", "202601010000"])
            .arg(dir.join("one.big"))
            .status()
            .unwrap()
            .success());
        git(&dir, &["add", "-A"]).unwrap();
        git(&dir, &["commit", "-qm", "big"]).unwrap();
        assert_eq!(git(&dir, &["show", "HEAD:one.big"]).unwrap(), "CONTENTS");
        let c = mark(&dir);
        assert!(!c.had_changes, "every such file would be a change");
        assert!(changed_since(&c).is_empty());
        // Changed by the host before sharing, it is held as it is.
        fs::write(dir.join("one.big"), "changed\n").unwrap();
        let c = mark(&dir);
        assert!(c.had_changes);
        assert!(changed_since(&c).is_empty());
        fs::write(dir.join("one.big"), "a guest's\n").unwrap();
        assert_eq!(changed_since(&c), ["one.big"]);
    }

    #[test]
    fn what_cannot_be_read_is_left_out_and_named() {
        let Some(dir) = repo("unread") else { return };
        fs::write(dir.join("b.txt"), "the host's\n").unwrap();
        fs::write(dir.join("locked"), "x").unwrap();
        fs::set_permissions(dir.join("locked"), fs::Permissions::from_mode(0o000)).unwrap();
        pipe(&dir.join("pipe"));
        fs::create_dir_all(dir.join("other")).unwrap();
        git(&dir.join("other"), &["init", "-q"]).unwrap();
        fs::write(dir.join("other/x"), "x").unwrap();
        let c = mark(&dir);
        // The tests of a container run as root, whom no mode keeps out.
        let mut left_out = c.left_out.clone();
        left_out.retain(|p| p != "locked");
        assert_eq!(left_out, ["other/"]);
        fs::write(dir.join("b.txt"), "a guest's\n").unwrap();
        assert_eq!(changed_since(&c), ["b.txt"]);
        let _ = fs::set_permissions(dir.join("locked"), fs::Permissions::from_mode(0o644));
    }

    #[test]
    fn a_pipe_where_git_keeps_its_files_stops_nothing() {
        let Some(dir) = repo("pipes") else { return };
        let began = Instant::now();
        fs::remove_file(dir.join(".git/index")).unwrap();
        pipe(&dir.join(".git/index"));
        assert!(create(&dir, &|_| false).unwrap_err().contains("the index:"));
        // Nor a link, which is copied from as readily as it was written to.
        fs::remove_file(dir.join(".git/index")).unwrap();
        symlink("/etc/hosts", dir.join(".git/index")).unwrap();
        assert!(create(&dir, &|_| false).unwrap_err().contains("the index:"));
        fs::remove_file(dir.join(".git/index")).unwrap();
        git(&dir, &["reset", "-q"]).unwrap();
        let c = mark(&dir);
        // On the way out, the repository's index is not looked at at all.
        fs::remove_file(dir.join(".git/index")).unwrap();
        pipe(&dir.join(".git/index"));
        let _ = fs::remove_file(dir.join(".git/config"));
        pipe(&dir.join(".git/config"));
        fs::write(dir.join("a.txt"), "a guest's\n").unwrap();
        let changes = c.changes().unwrap();
        assert_eq!(changes.changed, ["a.txt"]);
        assert_eq!(changes.orders, [".git/config"]);
        assert!(began.elapsed() < Duration::from_secs(20));
    }

    #[test]
    fn git_is_given_so_long_and_no_longer() {
        let began = Instant::now();
        let mut cmd = Command::new("sleep");
        cmd.arg("30");
        let why = finish(cmd, b"", began + Duration::from_millis(200)).unwrap_err();
        assert!(why.contains("too long"), "{why}");
        assert!(began.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn nothing_of_it_is_where_a_guest_can_write() {
        let Some(dir) = repo("own") else { return };
        let c = mark(&dir);
        let own = c.git.own.0.clone();
        let temp = std::env::temp_dir().canonicalize().unwrap();
        assert!(!own.starts_with(&temp), "{}", own.display());
        assert!(!own.starts_with(&dir));
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&own), 0o700);
        // Gone with the session.
        drop(c);
        assert!(!own.exists());
        // Nowhere that is only the host's is no checkpoint, and said.
        let why = create(&dir, &|p| !p.ends_with("git")).unwrap_err();
        assert!(why.contains("a guest can write"), "{why}");
        // And a git that a guest could have put there is not run.
        let why = create(&dir, &|_| true).unwrap_err();
        assert!(why.contains("not installed"), "{why}");
    }

    #[test]
    fn the_printed_command_is_short_enough_to_read() {
        let Some(dir) = repo("short") else { return };
        let mut c = mark(&dir);
        c.commit = "4f2a1b93c7de8801122334455667788990aabbcc".into();
        let cmd = c.restore_command();
        assert!(cmd.contains("4f2a1b93c7de"), "{cmd}");
        assert!(!cmd.contains("aabbcc"), "the full sha is noise: {cmd}");
        assert!(!cmd.contains('\n') && cmd.len() < 120, "{cmd}");
    }
}
