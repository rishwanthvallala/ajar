//! Pseudo-terminals on the host machine.
//!
//! `portable-pty` is blocking, so each pty's reader lives on its own OS
//! thread and pushes bytes into an async channel. Output also lands in a
//! fixed ring buffer, which is what a reconnecting client replays.
//!
//! A shell takes a while to start — half a second for a plain zsh, two for
//! one with a framework in its start-up files — and until 20 November a
//! guest who joined, or pressed New terminal, looked at an empty box for that
//! long. So one shell is kept started that nobody has asked for yet
//! ([`PtyRegistry::warm`]): the next terminal opened is that one, at its
//! prompt, and another is started behind it.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};

use anyhow::{Context, Result};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use tokio::sync::mpsc::UnboundedSender;
use tracing::debug;

use crate::outbound::{Counted, OnItsWay};

/// Per-pty scrollback kept for replay. Small on purpose: a client has to
/// re-parse every escape sequence in it, and a megabyte takes visibly long.
const RING_CAPACITY: usize = 256 * 1024;

/// Typing and pastes waiting for a program to read them, per terminal. Past
/// this the input is dropped: a program that never reads would otherwise hold
/// everything anyone pastes at it, for ever.
const MAX_QUEUED_INPUT: usize = 1024 * 1024;

/// Fixed-size overwriting buffer of recent terminal output.
pub struct Ring {
    buf: Vec<u8>,
    capacity: usize,
}

impl Ring {
    fn new(capacity: usize) -> Self {
        Self {
            buf: Vec::with_capacity(capacity.min(64 * 1024)),
            capacity,
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
        if self.buf.len() > self.capacity {
            let overflow = self.buf.len() - self.capacity;
            self.buf.drain(..overflow);
        }
    }

    fn snapshot(&self) -> Vec<u8> {
        self.buf.clone()
    }
}

/// One live terminal.
pub struct PtySession {
    pub cols: u16,
    pub rows: u16,
    pub opened_by: u32,
    /// The shell's pid, so the control panel can account for everything
    /// running underneath it.
    pub pid: Option<u32>,
    /// Taken when the terminal is over, which is when it is dropped.
    held: Option<Held>,
    ring: Arc<Mutex<Ring>>,
    /// Whether what the shell prints is sent on as it comes. Not for a shell
    /// kept ready, which is nobody's terminal yet: what it prints waits in
    /// the ring. Read and set with the ring held, so every byte is either in
    /// the replay a terminal starts with or sent after it, never both.
    sending: Arc<AtomicBool>,
    on_its_way: Arc<OnItsWay>,
}

/// What a terminal is made of, and what has to be ended with it, in order.
struct Held {
    master: Box<dyn MasterPty + Send>,
    input: Input,
    child: Box<dyn portable_pty::Child + Send + Sync>,
}

/// The status of a shell whose terminal was closed under it: 128 and the
/// signal that says so, as a shell reports one.
pub const HUNG_UP: i32 = 129;

/// How long a program has to end once its terminal is gone, before it is
/// ended.
const TO_END: std::time::Duration = std::time::Duration::from_secs(1);

impl Held {
    /// End the shell and what it was running, and only then let go of the
    /// terminal. Waits, so never on the agent's loop.
    ///
    /// Until 23 December closing a terminal dropped these and no more. The
    /// thread that reads the terminal holds it open too, so nothing was hung
    /// up and the program in it ran on; nobody waited for the shell, which
    /// stayed in the process table; and the writer, dropped, writes a newline
    /// and an end-of-file — which ran whatever a guest had half typed.
    fn end(mut self) {
        // Not what was queued either: it was for a terminal somebody closed.
        self.input.epoch.fetch_add(1, Ordering::Relaxed);
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            #[cfg(unix)]
            let job = self
                .master
                .process_group_leader()
                .filter(|job| Some(*job as u32) != self.child.process_id());
            // SIGHUP, a quarter of a second to take it, and SIGKILL. As the
            // shell ends the system hangs up its terminal, which is what
            // tells the program running in it.
            let _ = self.child.kill();
            let _ = self.child.wait();
            #[cfg(unix)]
            if let Some(job) = job {
                let until = std::time::Instant::now() + TO_END;
                while signal_group("-0", job) {
                    if std::time::Instant::now() > until {
                        signal_group("-KILL", job);
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
            }
        }
        // Now there is no shell to read what dropping the writer writes.
        let Input { tx, writer, .. } = self.input;
        drop(tx);
        #[cfg(target_os = "linux")]
        wake(&writer, self.master.tty_name());
        // Ended or left behind, never waited for without end: somebody is
        // waiting for this to be over, the host who pressed ctrl-c perhaps.
        let until = std::time::Instant::now() + TO_END;
        while !writer.is_finished() && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        if !writer.is_finished() {
            debug!("a terminal's writer is still waiting after its programs have gone");
        }
    }
}

/// Let a writer that is waiting for room in a terminal finish, by reading what
/// is in its way. Linux leaves a write to a terminal waiting for a program to
/// read it when there is none left that could, where macOS fails it: the
/// thread stayed, and the terminal with it, for as long as the agent ran.
#[cfg(target_os = "linux")]
fn wake(writer: &std::thread::JoinHandle<Box<dyn Write + Send>>, tty: Option<std::path::PathBuf>) {
    use std::os::unix::fs::OpenOptionsExt;
    /// `O_NOCTTY`, so that it does not become the agent's own terminal, and
    /// `O_NONBLOCK`, since there may be nothing to read.
    const HOW: i32 = 0o400 | 0o4000;
    if writer.is_finished() {
        return;
    }
    let tty = tty.and_then(|path| {
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(HOW)
            .open(path)
            .ok()
    });
    let Some(mut tty) = tty else { return };
    let until = std::time::Instant::now() + TO_END;
    let mut unread = [0; 4096];
    while !writer.is_finished() && std::time::Instant::now() < until {
        if !matches!(tty.read(&mut unread), Ok(n) if n > 0) {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }
}

/// Send a process group a signal, and say whether there was one to send it
/// to. Through the shell's own `kill`, which every system has, and which
/// keeps this crate free of `unsafe`. With no `--` before the group: Debian's
/// shell takes one for a process.
#[cfg(unix)]
fn signal_group(signal: &str, group: i32) -> bool {
    std::process::Command::new("/bin/sh")
        .args(["-c", "kill \"$1\" \"-$2\"", "ajar-end", signal])
        .arg(group.to_string())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

impl Drop for PtySession {
    fn drop(&mut self) {
        let Some(held) = self.let_go() else {
            return;
        };
        // Handed over rather than captured, so that a thread that cannot be
        // started — a full process table is when somebody closes terminals —
        // does not drop them here, newline and all.
        let (tx, rx) = mpsc::channel::<Held>();
        let started = std::thread::Builder::new()
            .name("ajar-pty-end".into())
            .spawn(move || {
                if let Ok(held) = rx.recv() {
                    held.end();
                }
            });
        match started {
            Ok(_) => drop(tx.send(held)),
            Err(_) => held.end(),
        }
    }
}

/// The size a shell is started at before anyone has said theirs.
const UNASKED: (u16, u16) = (80, 24);

/// The size of a terminal, for one asked for. A terminal is as small as the
/// smallest window on it, for everybody, so one guest saying one column by one
/// row left everyone with that; and a program that keeps a screen allocates
/// what it is told. `None` for a page that has no size to give, as one in a
/// tab nobody is looking at has not.
pub fn fitting(cols: u16, rows: u16) -> Option<(u16, u16)> {
    (cols > 0 && rows > 0).then(|| (cols.clamp(20, 1000), rows.clamp(4, 500)))
}

/// A shell started ahead of being asked for.
struct Spare {
    id: u32,
    session: PtySession,
    /// What the host was running when it started, which its process limit
    /// was set from.
    in_use: Option<u32>,
}

/// A terminal's input, written by a thread of its own.
///
/// A pty takes only so much input before the program on it reads some — about
/// a kilobyte, on macOS — and past that a write blocks. It used to be written
/// from the agent's one loop, so a paste into a terminal running `sleep`, or
/// anything else not reading, stopped the whole agent: every terminal, every
/// document, the panel, and ctrl-c. Now only that terminal waits, as it would
/// in any terminal emulator.
struct Input {
    tx: mpsc::Sender<(u64, Vec<u8>)>,
    /// The thread, which gives the writer back when it is done: see
    /// [`Held::end`] for why it may not be dropped just anywhere.
    writer: std::thread::JoinHandle<Box<dyn Write + Send>>,
    queued: Arc<AtomicUsize>,
    /// Bumped by an interrupt. Input queued before it is dropped unwritten,
    /// so a ctrl-c is not stuck behind the paste it is meant to stop.
    epoch: Arc<AtomicU64>,
}

impl Input {
    fn start(id: u32, mut writer: Box<dyn Write + Send>) -> Result<Self> {
        let (tx, rx) = mpsc::channel::<(u64, Vec<u8>)>();
        let queued = Arc::new(AtomicUsize::new(0));
        let epoch = Arc::new(AtomicU64::new(0));
        let (left, current) = (queued.clone(), epoch.clone());
        let writer = std::thread::Builder::new()
            .name(format!("ajar-pty-in-{id}"))
            .spawn(move || {
                for (sent_in, bytes) in rx {
                    left.fetch_sub(bytes.len(), Ordering::Relaxed);
                    if sent_in < current.load(Ordering::Relaxed) {
                        continue;
                    }
                    if writer
                        .write_all(&bytes)
                        .and_then(|_| writer.flush())
                        .is_err()
                    {
                        break;
                    }
                }
                writer
            })
            .context("spawning pty writer thread")?;
        Ok(Self {
            tx,
            writer,
            queued,
            epoch,
        })
    }

    fn send(&self, bytes: &[u8]) -> Result<()> {
        // ctrl-c, ctrl-\ and ctrl-z: whatever is still waiting was meant to
        // be interrupted too.
        let epoch = if bytes.iter().any(|b| matches!(b, 0x03 | 0x1c | 0x1a)) {
            self.epoch.fetch_add(1, Ordering::Relaxed) + 1
        } else {
            self.epoch.load(Ordering::Relaxed)
        };
        if self.queued.load(Ordering::Relaxed) + bytes.len() > MAX_QUEUED_INPUT {
            debug!("terminal input backed up; dropping {} bytes", bytes.len());
            return Ok(());
        }
        self.queued.fetch_add(bytes.len(), Ordering::Relaxed);
        self.tx
            .send((epoch, bytes.to_vec()))
            .context("the terminal has closed")
    }
}

impl PtySession {
    /// Take what has to be ended. What it still prints is read and goes
    /// nowhere, however much is on its way.
    fn let_go(&mut self) -> Option<Held> {
        self.sending.store(false, Ordering::Release);
        self.on_its_way.wake();
        self.held.take()
    }

    fn held(&mut self) -> &mut Held {
        self.held.as_mut().expect("held until it is dropped")
    }

    /// Queue input for the terminal. Never blocks: see `Input`.
    pub fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.held().input.send(bytes)
    }

    /// How the shell ended, just after it has: its terminal is let go of a
    /// moment before there is a status to ask for.
    fn status(&mut self) -> i32 {
        for _ in 0..25 {
            match self.held().child.try_wait() {
                Ok(Some(status)) => return status.exit_code() as i32,
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(2)),
                Err(_) => break,
            }
        }
        HUNG_UP
    }

    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<()> {
        self.cols = cols;
        self.rows = rows;
        self.held()
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("resizing pty")?;
        Ok(())
    }

    pub fn replay(&self) -> Vec<u8> {
        self.ring.lock().expect("ring poisoned").snapshot()
    }
}

/// Output emitted by a pty, on its way to the relay.
pub struct PtyOutput {
    pub pty_id: u32,
    pub bytes: Vec<u8>,
    /// What the terminal waits for before it is read much further.
    pub counted: Counted,
}

/// A pty that has exited.
pub struct PtyExit {
    pub pty_id: u32,
}

pub struct PtyRegistry {
    sessions: HashMap<u32, PtySession>,
    on_its_way: Arc<OnItsWay>,
    next_id: u32,
    /// The shell, or the sandbox wrapped around it. The process limit goes
    /// around this at each open, because its value depends on what the host is
    /// running at that moment.
    launch: (String, Vec<String>),
    confined: bool,
    cargo_home: Option<std::path::PathBuf>,
    limits: crate::limits::Limits,
    cwd: std::path::PathBuf,
    /// Variables removed from every guest shell's environment. See
    /// [`crate::secrets::withheld_env`].
    withheld: Vec<String>,
    /// The shell kept ready for the next terminal, if there is one.
    spare: Option<Spare>,
}

impl PtyRegistry {
    pub fn new(
        cwd: std::path::PathBuf,
        sandbox: &crate::sandbox::Sandbox,
        limits: crate::limits::Limits,
        withheld: Vec<String>,
    ) -> Self {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
        let (program, args) = sandbox.wrap(&shell);
        // Ids start at 1 because 0 means "this frame is JSON, not stream bytes".
        let confined = sandbox.is_confined();
        let cargo_home = confined
            .then(|| std::env::var_os("HOME"))
            .flatten()
            .map(std::path::PathBuf::from)
            .map(|home| home.join(".cache/ajar/cargo"));
        if let Some(path) = &cargo_home {
            // Landlock can only grant paths that exist when the ruleset is
            // applied. The agent creates the isolated Cargo home first.
            let _ = std::fs::create_dir_all(path);
        }
        Self {
            sessions: HashMap::new(),
            on_its_way: Default::default(),
            next_id: 1,
            launch: (program, args),
            confined,
            cargo_home,
            limits,
            cwd,
            withheld,
            spare: None,
        }
    }

    /// Whether another terminal may be opened, and why not if not.
    pub fn may_open(&self) -> Result<(), String> {
        if self.sessions.len() >= self.limits.terminals {
            return Err(format!(
                "{} terminals already open, which is the limit for one session",
                self.limits.terminals
            ));
        }
        Ok(())
    }

    pub fn ids(&self) -> Vec<u32> {
        let mut v: Vec<u32> = self.sessions.keys().copied().collect();
        v.sort_unstable();
        v
    }

    /// `(pty_id, shell_pid)` for everything we can account for.
    pub fn roots(&self) -> Vec<(u32, u32)> {
        let mut v: Vec<(u32, u32)> = self
            .sessions
            .iter()
            .filter_map(|(id, s)| s.pid.map(|pid| (*id, pid)))
            .collect();
        v.sort_unstable();
        v
    }

    pub fn get_mut(&mut self, id: u32) -> Option<&mut PtySession> {
        self.sessions.get_mut(&id)
    }

    pub fn get(&self, id: u32) -> Option<&PtySession> {
        self.sessions.get(&id)
    }

    /// Close a terminal, and end what runs in it. Whether there was one.
    pub fn remove(&mut self, id: u32) -> bool {
        self.sessions.remove(&id).is_some()
    }

    /// A shell has ended. How, if it was a terminal, which everyone is then
    /// told has closed — nothing when it was the one kept ready, which nobody
    /// was ever told of.
    pub fn exited(&mut self, id: u32) -> Option<i32> {
        if self.spare.as_ref().is_some_and(|spare| spare.id == id) {
            self.spare = None;
            return None;
        }
        self.sessions.remove(&id).map(|mut ended| ended.status())
    }

    /// End every terminal, and wait for that. For the way out: what is still
    /// ending when the agent does is not ended.
    pub fn end_all(&mut self) {
        let spare = self.spare.take().map(|spare| spare.session);
        let ending: Vec<_> = self
            .sessions
            .drain()
            .map(|(_, session)| session)
            .chain(spare)
            .filter_map(|mut session| session.let_go())
            .collect();
        std::thread::scope(|scope| {
            for held in ending {
                scope.spawn(|| held.end());
            }
        });
    }

    /// Start a shell for whoever opens a terminal next, unless one is
    /// waiting already. Its failing to start is nobody's problem yet: the
    /// terminal that would have used it starts its own.
    pub fn warm(&mut self, out: UnboundedSender<PtyOutput>, exits: UnboundedSender<PtyExit>) {
        if self.spare.is_some() {
            return;
        }
        let id = self.next_id;
        self.next_id += 1;
        match self.spawn(id, UNASKED.0, UNASKED.1, 0, false, out, exits) {
            Ok((session, in_use)) => {
                self.spare = Some(Spare {
                    id,
                    session,
                    in_use,
                })
            }
            Err(e) => debug!("no shell kept ready: {e:#}"),
        }
    }

    /// A terminal for `opened_by`: its id, and what its shell has printed
    /// already — the prompt of the one kept ready, to be sent with the news
    /// of it; nothing for one started now. `out` carries what it prints from
    /// here on.
    pub fn open(
        &mut self,
        cols: u16,
        rows: u16,
        opened_by: u32,
        out: UnboundedSender<PtyOutput>,
        exits: UnboundedSender<PtyExit>,
    ) -> Result<(u32, Vec<u8>)> {
        // Not for a terminal narrower than the one it was started at: what a
        // shell prints as it starts is laid out for that width — zsh's mark
        // for an unfinished line is a row of spaces exactly as wide — and
        // replayed into a phone's forty columns it wraps into a line of its
        // own above the prompt. A narrow terminal starts its own, as before.
        let fits = self
            .spare
            .as_ref()
            .is_some_and(|spare| cols >= spare.session.cols);
        if let Some(mut spare) = if fits { self.spare.take() } else { None } {
            // Its process limit is what the host was running when it started,
            // and some. A host who has started a great deal since — a browser,
            // a build — would leave this guest short: then it is not used.
            let guests: Vec<u32> = self.roots().into_iter().map(|(_, pid)| pid).collect();
            let roomy = match (spare.in_use, crate::limits::in_use(&guests)) {
                (Some(then), Some(now)) => now <= then.saturating_add(self.limits.processes / 2),
                _ => true,
            };
            let running = matches!(spare.session.held().child.try_wait(), Ok(None));
            if roomy && running {
                spare.session.opened_by = opened_by;
                let _ = spare.session.resize(cols, rows);
                let printed = {
                    let ring = spare.session.ring.lock().expect("ring poisoned");
                    spare.session.sending.store(true, Ordering::Release);
                    ring.snapshot()
                };
                self.sessions.insert(spare.id, spare.session);
                self.warm(out, exits);
                return Ok((spare.id, printed));
            }
            // Dropped here, and its shell with it.
        }
        let id = self.next_id;
        self.next_id += 1;
        let (session, _) =
            self.spawn(id, cols, rows, opened_by, true, out.clone(), exits.clone())?;
        self.sessions.insert(id, session);
        self.warm(out, exits);
        Ok((id, Vec::new()))
    }

    /// Spawn a shell and start pumping its output into `out` — at once, or
    /// only once it is somebody's (`sending`). With it, what the host was
    /// running, which its process limit was set from.
    #[allow(clippy::too_many_arguments)]
    fn spawn(
        &self,
        id: u32,
        cols: u16,
        rows: u16,
        opened_by: u32,
        sending: bool,
        out: UnboundedSender<PtyOutput>,
        exits: UnboundedSender<PtyExit>,
    ) -> Result<(PtySession, Option<u32>)> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("opening pty")?;

        // Limits outermost: rlimits are inherited across `exec`, so whatever
        // the sandbox launches inherits them too.
        let guests: Vec<u32> = self.roots().into_iter().map(|(_, pid)| pid).collect();
        let in_use = crate::limits::in_use(&guests);
        let (program, mut args) =
            self.limits
                .wrap(self.launch.0.clone(), self.launch.1.clone(), in_use);
        #[cfg(unix)]
        crate::sandbox::Sandbox::for_tty(&mut args, pair.master.tty_name());
        let mut cmd = CommandBuilder::new(&program);
        for arg in &args {
            cmd.arg(arg);
        }
        cmd.cwd(&self.cwd);
        // The builder starts from this process's own environment, which is the
        // host's shell — so without this, every credential the host had
        // exported was one `env` away from a guest.
        for name in &self.withheld {
            cmd.env_remove(name);
        }
        cmd.env_remove(crate::secrets::LEFT);
        // Without this many programs assume a dumb terminal and refuse colour.
        cmd.env("TERM", "xterm-256color");
        cmd.env("AJAR", "1");
        if self.confined {
            // The home directory is not writable inside the sandbox, and a
            // shell that cannot save its history says so on every exit.
            cmd.env("HISTFILE", "/dev/null");
            if let Some(path) = &self.cargo_home {
                cmd.env("CARGO_HOME", path);
            }
        }

        let child = pair.slave.spawn_command(cmd).context("spawning shell")?;
        let pid = child.process_id();
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .context("cloning pty reader")?;
        let input = Input::start(id, pair.master.take_writer().context("taking pty writer")?)?;
        let ring = Arc::new(Mutex::new(Ring::new(RING_CAPACITY)));
        let sending = Arc::new(AtomicBool::new(sending));

        let ring_for_thread = ring.clone();
        let sending_for_thread = sending.clone();
        let on_its_way = self.on_its_way.clone();
        std::thread::Builder::new()
            .name(format!("ajar-pty-{id}"))
            .spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let bytes = buf[..n].to_vec();
                            let send = {
                                let mut ring = ring_for_thread.lock().expect("ring poisoned");
                                ring.push(&bytes);
                                sending_for_thread.load(Ordering::Acquire)
                            };
                            // Read on with nobody to send it to: a shell
                            // waits, as it ends, for what it printed to be
                            // taken.
                            if send {
                                let counted = on_its_way.count(bytes.len());
                                let _ = out.send(PtyOutput {
                                    pty_id: id,
                                    bytes,
                                    counted,
                                });
                                on_its_way
                                    .wait_for_room(|| !sending_for_thread.load(Ordering::Acquire));
                            }
                        }
                        Err(e) => {
                            debug!("pty {id} read ended: {e}");
                            break;
                        }
                    }
                }
                let _ = exits.send(PtyExit { pty_id: id });
            })
            .context("spawning pty reader thread")?;

        Ok((
            PtySession {
                cols,
                rows,
                opened_by,
                pid,
                held: Some(Held {
                    master: pair.master,
                    input,
                    child,
                }),
                ring,
                sending,
                on_its_way: self.on_its_way.clone(),
            },
            in_use,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A terminal whose program is not reading: every write waits for `open`.
    struct Stuck {
        entered: mpsc::Sender<()>,
        open: Arc<Mutex<mpsc::Receiver<()>>>,
        got: Arc<Mutex<Vec<u8>>>,
    }

    impl Write for Stuck {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let _ = self.entered.send(());
            let _ = self.open.lock().unwrap().recv();
            self.got.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn input_to_a_terminal_that_is_not_reading_never_blocks_and_ctrl_c_jumps_the_queue() {
        let (entered_tx, entered) = mpsc::channel();
        let (open_tx, open_rx) = mpsc::channel();
        let got = Arc::new(Mutex::new(Vec::new()));
        let input = Input::start(
            1,
            Box::new(Stuck {
                entered: entered_tx,
                open: Arc::new(Mutex::new(open_rx)),
                got: got.clone(),
            }),
        )
        .unwrap();

        let started = std::time::Instant::now();
        input.send(b"first").unwrap();
        entered.recv().unwrap();
        // The writer is now stuck on "first". None of this may wait for it.
        input.send(&[b'x'; 64 * 1024]).unwrap();
        input.send(b"more").unwrap();
        input.send(b"\x03").unwrap();
        assert!(started.elapsed() < std::time::Duration::from_millis(500));

        for _ in 0..2 {
            open_tx.send(()).unwrap();
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while got.lock().unwrap().as_slice() != b"first\x03" {
            assert!(
                std::time::Instant::now() < deadline,
                "{:?}",
                String::from_utf8_lossy(&got.lock().unwrap())
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    #[test]
    fn a_terminal_with_a_paste_stuck_in_it_ends_and_takes_its_writer_with_it() {
        let (mut registry, out, _printed, exits, _ended) = registry();
        // It reads nothing, ever, so what is typed at it stays in the way.
        registry.launch.1 = vec!["-c".into(), "printf ready-%s 42; exec sleep 600".into()];
        let (id, _) = registry.open(80, 24, 7, out, exits).unwrap();
        registry
            .sessions
            .get_mut(&id)
            .unwrap()
            .write(format!("{}\n", "x".repeat(63)).repeat(512).as_bytes())
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(300));
        let held = registry.sessions.remove(&id).unwrap().let_go().unwrap();
        let queued = held.input.queued.clone();
        let (gone, went) = mpsc::channel();
        std::thread::spawn(move || {
            held.end();
            // What the writer holds of this goes when it does.
            let _ = gone.send(());
        });
        went.recv_timeout(std::time::Duration::from_secs(5))
            .expect("closing it waited for a program to read what was typed");
        assert_eq!(Arc::strong_count(&queued), 1, "its writer is still there");
    }

    /// A registry of plain shells in a folder of its own, and where what they print and their ends arrive.
    fn registry() -> (
        PtyRegistry,
        tokio::sync::mpsc::UnboundedSender<PtyOutput>,
        tokio::sync::mpsc::UnboundedReceiver<PtyOutput>,
        tokio::sync::mpsc::UnboundedSender<PtyExit>,
        tokio::sync::mpsc::UnboundedReceiver<PtyExit>,
    ) {
        let (out_tx, out_rx) = tokio::sync::mpsc::unbounded_channel();
        let (exit_tx, exit_rx) = tokio::sync::mpsc::unbounded_channel();
        let registry = PtyRegistry {
            sessions: HashMap::new(),
            on_its_way: Default::default(),
            next_id: 1,
            // A shell that says when it is up and then reads, as any does.
            launch: (
                "/bin/sh".into(),
                vec!["-c".into(), "printf ready-%s 42; exec cat".into()],
            ),
            confined: false,
            cargo_home: None,
            limits: crate::limits::Limits::new(
                crate::limits::DEFAULT_TERMINALS,
                crate::limits::DEFAULT_PROCESSES,
            ),
            cwd: std::env::temp_dir(),
            withheld: Vec::new(),
            spare: None,
        };
        (registry, out_tx, out_rx, exit_tx, exit_rx)
    }

    fn wait_for(what: &str, mut ready: impl FnMut() -> bool) {
        // Long, for a machine that is slow and not stuck.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while !ready() {
            assert!(std::time::Instant::now() < deadline, "never: {what}");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    #[test]
    fn a_terminal_opened_is_the_shell_kept_ready_at_its_prompt_and_another_is_started() {
        let (mut ptys, out_tx, mut out_rx, exit_tx, _exit_rx) = registry();
        ptys.warm(out_tx.clone(), exit_tx.clone());
        let spare = ptys.spare.as_ref().expect("a shell kept ready").id;
        assert!(
            ptys.ids().is_empty(),
            "a shell nobody asked for is not a terminal"
        );
        assert!(ptys.roots().is_empty() && ptys.may_open().is_ok());

        // It starts, and says so — into its ring, and to nobody.
        wait_for("the shell's first words", || {
            ptys.spare.as_ref().unwrap().session.replay() == b"ready-42"
        });
        assert!(
            out_rx.try_recv().is_err(),
            "what a spare shell printed was sent on"
        );

        // Opened: the same shell, at the asker's size, with what it had printed.
        let (id, printed) = ptys
            .open(132, 40, 7, out_tx.clone(), exit_tx.clone())
            .unwrap();
        assert_eq!((id, printed.as_slice()), (spare, b"ready-42".as_slice()));
        let opened = ptys.get(id).unwrap();
        assert_eq!((opened.cols, opened.rows, opened.opened_by), (132, 40, 7));
        // And another is behind it, a terminal of nobody's.
        let next = ptys.spare.as_ref().expect("another kept ready").id;
        assert_ne!(next, id);
        assert_eq!(ptys.ids(), vec![id]);

        // What it prints from here on is sent, once, and nothing of before.
        ptys.get_mut(id).unwrap().write(b"typed\n").unwrap();
        let mut seen = Vec::new();
        wait_for("its echo", || {
            while let Ok(output) = out_rx.try_recv() {
                assert_eq!(output.pty_id, id, "the next spare's words were sent on");
                seen.extend_from_slice(&output.bytes);
            }
            String::from_utf8_lossy(&seen).matches("typed").count() >= 2
        });
        assert!(
            !String::from_utf8_lossy(&seen).contains("ready-42"),
            "sent twice: {:?}",
            String::from_utf8_lossy(&seen)
        );
    }

    #[test]
    fn a_terminal_narrower_than_the_shell_kept_ready_starts_its_own() {
        let (mut ptys, out_tx, _out_rx, exit_tx, _exit_rx) = registry();
        ptys.warm(out_tx.clone(), exit_tx.clone());
        let spare = ptys.spare.as_ref().unwrap().id;
        wait_for("the shell's first words", || {
            ptys.spare.as_ref().unwrap().session.replay() == b"ready-42"
        });
        // A phone: its own shell, and nothing printed for another width.
        let (id, printed) = ptys
            .open(44, 30, 7, out_tx.clone(), exit_tx.clone())
            .unwrap();
        assert_ne!(id, spare);
        assert!(printed.is_empty());
        // The one kept ready is still there for a terminal it fits.
        assert_eq!(ptys.spare.as_ref().map(|s| s.id), Some(spare));
        let (wide, printed) = ptys.open(80, 24, 7, out_tx, exit_tx).unwrap();
        assert_eq!((wide, printed.as_slice()), (spare, b"ready-42".as_slice()));
    }

    #[test]
    fn a_spare_shell_that_ends_is_nobodys_terminal_closing() {
        let (mut ptys, out_tx, _out_rx, exit_tx, mut exit_rx) = registry();
        ptys.launch = ("/bin/sh".into(), vec!["-c".into(), "exit 3".into()]);
        ptys.warm(out_tx.clone(), exit_tx.clone());
        let spare = ptys.spare.as_ref().unwrap().id;
        let mut ended = None;
        wait_for("its end", || {
            ended = exit_rx.try_recv().ok().map(|e| e.pty_id);
            ended.is_some()
        });
        assert_eq!(ended, Some(spare));
        assert!(
            ptys.exited(spare).is_none(),
            "a shell nobody was told of was said to have closed"
        );
        assert!(ptys.spare.is_none());

        // One that has ended and not been noticed yet is not handed out.
        ptys.warm(out_tx.clone(), exit_tx.clone());
        let dead = ptys.spare.as_ref().unwrap().id;
        wait_for("the second one's end", || {
            matches!(
                ptys.spare.as_mut().unwrap().session.held().child.try_wait(),
                Ok(Some(_))
            )
        });
        ptys.launch = ("/bin/sh".into(), vec!["-c".into(), "exec cat".into()]);
        let (id, printed) = ptys.open(80, 24, 7, out_tx, exit_tx).unwrap();
        assert_ne!(id, dead);
        assert!(printed.is_empty());
        // A terminal that ends is one that closed.
        assert!(ptys.exited(id).is_some());
    }

    /// The status `ps` gives a process, nothing when there is none.
    fn state_of(pid: u32) -> String {
        let out = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// An interactive shell in a folder of its own, as a guest has.
    fn at_a_prompt(name: &str) -> (PtyRegistry, u32, std::path::PathBuf) {
        let (mut ptys, out_tx, _out_rx, exit_tx, _exit_rx) = registry();
        let dir = std::env::temp_dir().join(format!("ajar-pty-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        ptys.cwd = dir.clone();
        let script = "PS1='pro''mpt> ' exec /bin/bash --norc --noprofile -i";
        ptys.launch = ("/bin/sh".into(), vec!["-c".into(), script.into()]);
        let (id, _) = ptys.open(80, 24, 7, out_tx, exit_tx).unwrap();
        ptys.spare = None;
        wait_for("a prompt", || {
            let printed = ptys.get(id).unwrap().replay();
            String::from_utf8_lossy(&printed).contains("prompt> ")
        });
        (ptys, id, dir)
    }

    #[test]
    fn closing_a_terminal_never_runs_what_was_half_typed() {
        // At a prompt; and behind a program, where the shell would read it as
        // soon as that one ended.
        for running in ["", "sleep 300\n"] {
            let (mut ptys, id, dir) = at_a_prompt("half");
            let shell = ptys.get(id).unwrap().pid.unwrap();
            let session = ptys.get_mut(id).unwrap();
            session.write(running.as_bytes()).unwrap();
            // Until the program has the terminal, which then echoes.
            wait_for("the program", || {
                let leader = session.held().master.process_group_leader();
                running.is_empty() || leader != Some(shell as i32)
            });
            session.write(b"touch never-entered").unwrap();
            wait_for("its echo", || {
                let printed = ptys.get(id).unwrap().replay();
                String::from_utf8_lossy(&printed).contains("never-entered")
            });
            assert!(ptys.remove(id));
            std::thread::sleep(std::time::Duration::from_millis(500));
            assert!(
                !dir.join("never-entered").exists(),
                "half a line was run, after {running:?}"
            );
            wait_for("the shell's end", || state_of(shell).is_empty());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn closing_a_terminal_ends_what_runs_in_it() {
        // One that takes the news, and one that does not.
        for ignores in ["", "trap '' HUP TERM INT; "] {
            let (mut ptys, id, dir) = at_a_prompt("running");
            let shell = ptys.get(id).unwrap().pid.unwrap();
            let line =
                format!("/bin/sh -c \"{ignores}echo \\$\\$ > pid; while :; do sleep 1; done\"\n");
            ptys.get_mut(id).unwrap().write(line.as_bytes()).unwrap();
            let mut program = None;
            wait_for("the program", || {
                let written = std::fs::read_to_string(dir.join("pid")).unwrap_or_default();
                program = written.trim().parse::<u32>().ok();
                program.is_some()
            });
            let program = program.unwrap();
            assert!(!state_of(program).is_empty());
            assert!(ptys.remove(id));
            // The program is whoever adopted it's to wait for, and in a
            // container that may be nobody.
            wait_for("the program's end", || {
                state_of(program).is_empty() || state_of(program).starts_with('Z')
            });
            // The shell is ours: `ps` shows one not waited for as a zombie,
            // for as long as the agent runs.
            wait_for("the shell's end", || state_of(shell).is_empty());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn a_terminal_prints_no_faster_than_it_is_taken_and_nothing_is_lost() {
        use crate::outbound::MAX_ON_ITS_WAY;
        let (mut ptys, out_tx, mut out_rx, exit_tx, _exit_rx) = registry();
        // About three times what may be on its way.
        let script = "i=0; while [ $i -lt 100000 ]; do i=$((i+1)); echo $i; done; echo done";
        ptys.launch = ("/bin/sh".into(), vec!["-c".into(), script.into()]);
        let (id, printed) = ptys.open(80, 24, 7, out_tx, exit_tx).unwrap();
        assert!(printed.is_empty());

        // Nothing of it reaches the relay: it stops, a read over at the most.
        // By what is counted, not by what was printed: a machine quick enough
        // to read every line by itself stops a thousand lines in.
        let way = ptys.on_its_way.clone();
        wait_for("as much as may be on its way", || {
            way.now() >= MAX_ON_ITS_WAY
        });
        std::thread::sleep(std::time::Duration::from_millis(500));
        let ahead = way.now();
        assert!(ahead < MAX_ON_ITS_WAY + 8192 + 256, "{ahead} read ahead");
        let mut held = Vec::new();
        while let Ok(output) = out_rx.try_recv() {
            held.push(output);
        }

        // It does, and the terminal goes on from where it was.
        let mut all = Vec::new();
        for output in held {
            all.extend_from_slice(&output.bytes);
        }
        wait_for("the end of it", || {
            while let Ok(output) = out_rx.try_recv() {
                all.extend_from_slice(&output.bytes);
            }
            all.ends_with(b"done\r\n")
        });
        // Every line, once and in order. Not its carriage returns: macOS prints
        // one again when the terminal filled up between it and its newline.
        all.retain(|byte| *byte != b'\r');
        let want: String = (1..=100_000).map(|n| format!("{n}\n")).collect();
        let want = want + "done\n";
        let same = all.iter().zip(want.as_bytes()).take_while(|(a, b)| a == b);
        let at = same.count();
        assert!(
            all == want.as_bytes(),
            "{} came of {}, and from {at} on it was {:?}",
            all.len(),
            want.len(),
            String::from_utf8_lossy(&all[at.saturating_sub(16)..all.len().min(at + 32)])
        );
        assert!(ptys.remove(id));
    }

    #[test]
    fn a_terminal_that_is_held_back_can_be_closed() {
        let (mut ptys, out_tx, mut out_rx, exit_tx, mut exit_rx) = registry();
        ptys.launch = ("/bin/sh".into(), vec!["-c".into(), "exec yes".into()]);
        let (id, _) = ptys.open(80, 24, 7, out_tx, exit_tx).unwrap();
        ptys.spare = None;
        std::thread::sleep(std::time::Duration::from_millis(500));
        let shell = ptys.get(id).unwrap().pid.unwrap();
        assert!(ptys.remove(id));
        wait_for("its end", || state_of(shell).is_empty());
        wait_for("its reader's", || {
            exit_rx.try_recv().is_ok_and(|exit| exit.pty_id == id)
        });
        while out_rx.try_recv().is_ok() {}
    }

    #[test]
    fn the_way_out_waits_for_every_terminal_to_end() {
        let (mut ptys, id, dir) = at_a_prompt("way-out");
        let shell = ptys.get(id).unwrap().pid.unwrap();
        ptys.end_all();
        assert!(state_of(shell).is_empty() && ptys.ids().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_shell_that_ends_says_how() {
        let (mut ptys, id, dir) = at_a_prompt("status");
        ptys.get_mut(id).unwrap().write(b"exit 7\n").unwrap();
        let shell = ptys.get(id).unwrap().pid.unwrap();
        wait_for("its end", || {
            state_of(shell).is_empty() || state_of(shell).starts_with('Z')
        });
        assert_eq!(ptys.exited(id), Some(7));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn input_past_the_cap_is_dropped_not_held() {
        let (entered_tx, entered) = mpsc::channel();
        let (_open_tx, open_rx) = mpsc::channel::<()>();
        let input = Input::start(
            1,
            Box::new(Stuck {
                entered: entered_tx,
                open: Arc::new(Mutex::new(open_rx)),
                got: Arc::new(Mutex::new(Vec::new())),
            }),
        )
        .unwrap();
        input.send(b"first").unwrap();
        entered.recv().unwrap();
        for _ in 0..4 {
            input.send(&vec![b'x'; MAX_QUEUED_INPUT / 2]).unwrap();
        }
        assert!(input.queued.load(Ordering::Relaxed) <= MAX_QUEUED_INPUT);
    }

    #[test]
    fn one_page_cannot_shrink_a_terminal_to_nothing() {
        assert_eq!(fitting(132, 40), Some((132, 40)));
        // A phone's is a size like any other.
        assert_eq!(fitting(38, 12), Some((38, 12)));
        assert_eq!(fitting(1, 1), Some((20, 4)));
        assert_eq!(fitting(65535, 65535), Some((1000, 500)));
        assert_eq!(fitting(0, 24), None);
    }

    #[test]
    fn ring_keeps_only_the_tail() {
        let mut r = Ring::new(8);
        r.push(b"abcdef");
        r.push(b"ghijkl");
        assert_eq!(r.snapshot(), b"efghijkl");
    }

    #[test]
    fn ring_handles_one_oversized_write() {
        let mut r = Ring::new(4);
        r.push(b"abcdefghij");
        assert_eq!(r.snapshot(), b"ghij");
    }
}
