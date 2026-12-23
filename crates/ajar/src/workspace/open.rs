//! Opening a file for a guest: the one way any of them is.
//!
//! Reads used to ask whether a path was one the tree shows, and then open it
//! by its name. Between the two, a guest with a shell could swap the file for
//! a link to anything the host can read — one try in seven came back with it
//! — and a pipe made in the folder, which opens only when somebody writes to
//! the other end, stopped the agent for everyone until it was killed.
//!
//! So a file is opened a name at a time from the folder down, each compared
//! with what its folder said it was — never a link — and never waited for.
//! What was opened is asked whether it is a file, and only that is read.

use std::io::{Error, ErrorKind, Read, Result};
use std::path::{Component, Path};

use cap_std::ambient_authority;
use cap_std::fs::{Dir, File, Metadata, OpenOptions};

use super::Filter;

/// Why a guest does not get a file.
#[derive(Debug)]
pub enum NoFile {
    /// Not there, not inside the folder, or hidden from the tree.
    NotShared,
    Folder,
    /// A pipe, a socket, a device: nothing with contents to give.
    NotAFile,
    /// It could not be opened just now, which says nothing about the file: no
    /// descriptors left, or replaced again each time it was looked at.
    Failed(Error),
}

impl std::fmt::Display for NoFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            NoFile::NotShared => f.write_str("not shared"),
            NoFile::Folder => f.write_str("a directory"),
            NoFile::NotAFile => f.write_str("not a file, but a pipe, a socket or a device"),
            NoFile::Failed(e) => write!(f, "could not be opened: {e}"),
        }
    }
}

impl Filter {
    /// A file the tree shows, open for reading. A link in the folder to a
    /// file in it opens that file.
    pub fn open_shared(&self, rel: &str) -> std::result::Result<std::fs::File, NoFile> {
        let real = self.resolve_shared(rel).ok_or(NoFile::NotShared)?;
        let root = self.root().canonicalize().map_err(NoFile::Failed)?;
        let inside = real.strip_prefix(&root).map_err(|_| NoFile::NotShared)?;
        let dir = Dir::open_ambient_dir(&root, ambient_authority()).map_err(NoFile::Failed)?;
        open_regular(&dir, inside)
            .map(File::into_std)
            .map_err(|e| match e.kind() {
                ErrorKind::NotFound | ErrorKind::NotADirectory => NoFile::NotShared,
                ErrorKind::IsADirectory => NoFile::Folder,
                ErrorKind::Unsupported => NoFile::NotAFile,
                _ => NoFile::Failed(e),
            })
    }
}

/// Open the regular file `rel` under `dir`, through no link and without
/// waiting. `Unsupported` is what is there and not a regular file.
pub fn open_regular(dir: &Dir, rel: &Path) -> Result<File> {
    // Replaced as it was being opened is what an editor's save does to a
    // file, too: looked at again, a few times.
    let mut last = Error::from(ErrorKind::NotFound);
    for _ in 0..4 {
        match open_once(dir, rel) {
            Err(e) if e.kind() == ErrorKind::ResourceBusy => last = e,
            done => return done,
        }
    }
    Err(last)
}

fn open_once(dir: &Dir, rel: &Path) -> Result<File> {
    let mut names = Vec::new();
    for part in rel.components() {
        match part {
            Component::Normal(name) => names.push(Path::new(name)),
            _ => return Err(ErrorKind::NotFound.into()),
        }
    }
    let Some(name) = names.pop() else {
        return Err(ErrorKind::IsADirectory.into());
    };
    let mut within: Option<Dir> = None;
    for folder in names {
        let above = within.as_ref().unwrap_or(dir);
        let seen = above.symlink_metadata(folder)?;
        if !seen.is_dir() {
            return Err(ErrorKind::NotADirectory.into());
        }
        let next = above.open_dir(folder)?;
        same(&seen, &next.dir_metadata()?)?;
        within = Some(next);
    }
    let within = within.as_ref().unwrap_or(dir);
    let seen = within.symlink_metadata(name)?;
    if seen.is_dir() {
        return Err(ErrorKind::IsADirectory.into());
    }
    if !seen.is_file() {
        return Err(ErrorKind::Unsupported.into());
    }
    let mut how = OpenOptions::new();
    how.read(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        how.custom_flags(NONBLOCK);
    }
    let file = within.open_with(name, &how)?;
    let opened = file.metadata()?;
    if !opened.is_file() {
        return Err(ErrorKind::ResourceBusy.into());
    }
    same(&seen, &opened)?;
    Ok(file)
}

/// `O_NONBLOCK`: a pipe opens at once rather than when somebody writes to it.
/// Nothing else about reading a regular file changes.
#[cfg(any(target_os = "linux", target_os = "android"))]
const NONBLOCK: i32 = 0o4000;
#[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
const NONBLOCK: i32 = 0x4;

/// Whether what was opened is what was seen: anything else was put there in
/// between, by a link or by a rename.
#[cfg(unix)]
fn same(seen: &Metadata, opened: &Metadata) -> Result<()> {
    use cap_std::fs::MetadataExt;
    if (seen.dev(), seen.ino()) == (opened.dev(), opened.ino()) {
        Ok(())
    } else {
        Err(Error::new(
            ErrorKind::ResourceBusy,
            "it was replaced while it was being opened",
        ))
    }
}
#[cfg(not(unix))]
fn same(_: &Metadata, _: &Metadata) -> Result<()> {
    Ok(())
}

/// A file by its own path, for what the agent reads for itself: opened
/// without waiting, and an error if it is not a regular file.
pub fn open_plain(path: &Path) -> Result<std::fs::File> {
    let mut how = std::fs::OpenOptions::new();
    how.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        how.custom_flags(NONBLOCK);
    }
    let file = how.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(ErrorKind::Unsupported.into());
    }
    Ok(file)
}

/// Up to `limit` bytes of it, and whether there were more.
pub fn read_up_to(file: impl Read, limit: usize) -> Result<(Vec<u8>, bool)> {
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    let more = bytes.len() > limit;
    bytes.truncate(limit);
    Ok((bytes, more))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};
    use std::time::{Duration, Instant};

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ajar-open-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    fn pipe(path: &Path) {
        assert!(std::process::Command::new("mkfifo")
            .arg(path)
            .status()
            .unwrap()
            .success());
    }

    /// `f`, on a thread of its own: failing rather than hanging when it
    /// waits for a pipe nobody will write to.
    fn at_once<T: Send + 'static>(what: &str, f: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(f());
        });
        rx.recv_timeout(Duration::from_secs(5))
            .unwrap_or_else(|_| panic!("{what} waited on a pipe"))
    }

    #[test]
    fn nothing_waits_on_a_pipe() {
        let root = scratch("pipe");
        pipe(&root.join("pipe"));
        fs::write(root.join("a.txt"), "hello\n").unwrap();
        let (ws, _) = crate::workspace::Workspace::scan(&root, 100).unwrap();
        let filter = ws.filter();
        let entries = ws.under("");

        let f = filter.clone();
        let read = at_once("a read", move || {
            crate::workspace::Workspace::read_with(&f, "pipe")
        });
        assert!(
            matches!(read, ajar_proto::Fs::ReadError { ref message, .. } if message.contains("not a file")),
            "{read:?}"
        );
        assert!(at_once("opening it to edit", move || ws.editable("pipe")).is_err());
        let f = filter.clone();
        assert!(at_once("looking at it", move || crate::fileops::view(&f, "pipe")).is_err());
        let (f, r) = (filter.clone(), root.clone());
        assert!(at_once("the credential scan", move || crate::secrets::scan(&r, &f)).is_empty());
        let f = filter.clone();
        let zip = at_once("a download", move || {
            crate::archive::build(&f, "w", "", &entries)
        })
        .unwrap();
        assert_eq!(zip.files, 1, "the file beside it is still downloaded");
    }

    #[test]
    fn a_link_to_a_file_in_the_folder_opens_and_one_out_of_it_does_not() {
        let root = scratch("link");
        let outside = scratch("link-outside");
        fs::write(outside.join("theirs"), "the host's own").unwrap();
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("sub/real.txt"), "here").unwrap();
        fs::write(root.join(".gitignore"), "hidden\n").unwrap();
        fs::write(root.join("hidden"), "no").unwrap();
        symlink("sub/real.txt", root.join("inside")).unwrap();
        symlink("sub", root.join("folder")).unwrap();
        symlink(outside.join("theirs"), root.join("out")).unwrap();
        symlink("hidden", root.join("to-hidden")).unwrap();
        let filter = Filter::build(&root).unwrap();
        let text = |rel: &str| {
            filter
                .open_shared(rel)
                .map(|f| String::from_utf8(read_up_to(f, 100).unwrap().0).unwrap())
        };
        assert_eq!(text("inside").unwrap(), "here");
        assert_eq!(text("folder/real.txt").unwrap(), "here");
        assert!(matches!(text("out"), Err(NoFile::NotShared)));
        assert!(matches!(text("to-hidden"), Err(NoFile::NotShared)));
        assert!(matches!(text("sub"), Err(NoFile::Folder)));
    }

    #[test]
    fn a_file_swapped_for_a_link_out_is_never_read() {
        // The guest's side of it: a file and a link out of the folder taking
        // turns at one name, and at the folder above it, as fast as a shell
        // can rename them.
        let root = scratch("swap");
        let outside = scratch("swap-outside");
        fs::write(outside.join("f"), "OUTSIDE").unwrap();
        fs::create_dir_all(root.join("d")).unwrap();
        fs::write(root.join("d/f"), "inside").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let swapping = {
            let (root, outside, stop) = (root.clone(), outside.clone(), stop.clone());
            std::thread::spawn(move || {
                let mut n = 0u32;
                while !stop.load(Ordering::Relaxed) {
                    n += 1;
                    if n.is_multiple_of(2) {
                        let _ = symlink(outside.join("f"), root.join("d/l"));
                        let _ = fs::rename(root.join("d/l"), root.join("d/f"));
                        let _ = fs::write(root.join("d/n"), "inside");
                        let _ = fs::rename(root.join("d/n"), root.join("d/f"));
                    } else {
                        let _ = fs::rename(root.join("d"), root.join("e"));
                        let _ = symlink(&outside, root.join("d"));
                        let _ = fs::remove_file(root.join("d"));
                        let _ = fs::rename(root.join("e"), root.join("d"));
                    }
                }
            })
        };
        let filter = Filter::build(&root).unwrap();
        let until = Instant::now() + Duration::from_secs(3);
        let (mut read, mut out) = (0, 0);
        while Instant::now() < until {
            if let Ok(file) = filter.open_shared("d/f") {
                read += 1;
                let (bytes, _) = read_up_to(file, 100).unwrap();
                out += usize::from(bytes == b"OUTSIDE");
            }
        }
        stop.store(true, Ordering::Relaxed);
        swapping.join().unwrap();
        assert!(read > 0, "the file was never there to read");
        assert_eq!(out, 0, "of {read} reads, {out} were of a file outside");
    }
}
