//! The relay's entire state: a map from session id to who is connected.
//!
//! Deliberately in-memory. Nothing here persists, so a relay restart dropping
//! every session is correct rather than merely acceptable — a hosted session's
//! agent reconnects and rebuilds it, and a peer session's files were never
//! kept here in the first place.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use ajar_proto::{Participant, Role};
use axum::body::Bytes;
use dashmap::DashMap;
use sha2::{Digest, Sha256};

/// How long a session survives its host's socket dropping. Terminals keep
/// running the whole time — the agent process never noticed. Long enough to
/// cover a wifi handover or a laptop lid, short enough that an abandoned
/// session doesn't linger.
pub const HOST_GRACE: Duration = Duration::from_secs(45);

/// Guests a session remembers having let in. Far past any real session; a
/// bound only so a page minting secrets cannot grow it for ever.
pub const MAX_ADMITTED: usize = 1024;

/// Hex to bytes, or nothing for anything that is not hex.
fn decode_hex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) || text.len() > 128 {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect()
}

/// The sending half of a connection's bounded queue. Sends can fail — a
/// socket that has fallen too far behind is closed rather than fed a lossy
/// stream. Call sites ignore the result because the writer task tears the
/// connection down on their behalf.
pub type Tx = crate::outbox::Outbox;

/// Which sign-in a connection came with: the hash of its session token, as
/// the accounts database keeps it.
pub type SessionKey = Vec<u8>;

pub struct Conn {
    pub participant: Participant,
    pub tx: Tx,
}

/// Two axes, because they cost different things. Bytes are storage; file
/// count is what the tree, the watcher and the sync engine all pay for. A
/// repository of thirty thousand tiny files is far more expensive to us than
/// one fifty-megabyte video.
pub const MAX_SNAPSHOT_BYTES: u64 = 25 * 1024 * 1024;
pub const MAX_SNAPSHOT_FILES: u32 = 5_000;

/// The sealed copy of a workspace, kept so guests can still read it while the
/// host is away. Ciphertext: the relay has no key.
pub struct Snapshot {
    pub sealed: Vec<u8>,
    pub files: u32,
}

/// What kind of session this id holds.
///
/// Fixed when the session is created and never changes. The two shapes have
/// different routing rules and different lifetimes, and a session that could
/// be both would need every call site to ask which it is today.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    /// An agent and its guests. Dies with the agent, after a grace period.
    Hosted,
    /// N browsers, no centre. Dies when the last one leaves — the files it
    /// was editing live in the durable store, not here.
    Peer,
}

pub struct Session {
    pub shape: Shape,
    pub host: Option<Conn>,
    /// Latest sealed snapshot, if the host is syncing one.
    pub snapshot: Option<Snapshot>,
    /// Set when the host's socket drops without a deliberate close.
    pub host_left_at: Option<Instant>,
    pub guests: HashMap<u32, Conn>,
    /// In a peer room, the participants who own the pad, by the sign-in that
    /// made them owner. They stay when who may do what changes; everyone else
    /// reconnects and is checked again. Ending that sign-in ends them too.
    pub owners: HashMap<u32, SessionKey>,
    /// Sealed by the host. New guests are refused; existing ones stay.
    pub locked: bool,
    /// The hash of the key the host opened this session with, when it sent
    /// one. Only that key brings a host back into an away host's place.
    host_key: Option<Vec<u8>>,
    /// Hashes of the `resume` secrets of every guest let in, less anyone
    /// kicked: who a locked session still takes back after a blip.
    admitted: HashSet<Vec<u8>>,
    /// Which secret each guest here came in with, so a kick can revoke it.
    passes: HashMap<u32, Vec<u8>>,
    /// What the host speaks, from its handshake. Relayed to each guest so a
    /// version mismatch can be reported rather than felt.
    pub host_protocol: u32,
    next_id: u32,
    /// Participants here for a check (`usage::is_check`), whom the census
    /// leaves out of the people online. Ids are never given twice in a
    /// session, so one left here after its socket goes counts nobody.
    uncounted: HashSet<u32>,
}

impl Session {
    fn new(shape: Shape) -> Self {
        Self {
            shape,
            host: None,
            snapshot: None,
            host_left_at: None,
            host_key: None,
            admitted: HashSet::new(),
            passes: HashMap::new(),
            guests: HashMap::new(),
            owners: Default::default(),
            locked: false,
            uncounted: HashSet::new(),
            host_protocol: ajar_proto::PROTOCOL_UNVERSIONED,
            // In a hosted session 1 is reserved for the host, so guests start
            // at 2. A peer session has no reserved id and starts at 1 — but
            // never at 0, which is TARGET_ALL on the wire.
            next_id: match shape {
                Shape::Hosted => 2,
                Shape::Peer => 1,
            },
        }
    }

    fn take_id(&mut self) -> u32 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    pub fn participants(&self) -> Vec<Participant> {
        self.host
            .iter()
            .map(|c| c.participant.clone())
            .chain(self.guests.values().map(|c| c.participant.clone()))
            .collect()
    }

    /// One frame to every guest, shared among their queues, not copied into
    /// each (review M10).
    pub fn send_all_guests(&self, bytes: &Bytes) {
        for c in self.guests.values() {
            let _ = c.tx.send(bytes.clone());
        }
    }

    pub fn send_host(&self, bytes: &Bytes) {
        if let Some(h) = &self.host {
            let _ = h.tx.send(bytes.clone());
        }
    }

    /// Everyone except one participant. The sender of a broadcast does not
    /// need their own frame back, and echoing it would make a CRDT update
    /// look like a second edit.
    pub fn send_others(&self, except: u32, bytes: &Bytes) {
        for (id, c) in &self.guests {
            if *id != except {
                let _ = c.tx.send(bytes.clone());
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        self.host.is_none() && self.guests.is_empty()
    }

    /// Whether `tx` is the socket `participant` is here on. By the socket and
    /// not only the number: a host that took its place back keeps its number,
    /// and guests' and peers' start again when a session of the same name is
    /// made again, while a socket put out of the last one may still be open.
    pub fn holds(&self, participant: &Participant, tx: &Tx) -> bool {
        let conn = match participant.role {
            Role::Host => self.host.as_ref(),
            Role::Guest | Role::Peer => self.guests.get(&participant.id),
        };
        conn.is_some_and(|c| c.participant.id == participant.id && c.tx.same(tx))
    }

    /// Take somebody out, and tell whoever is left. `None` when they are not
    /// here. The two together, under the one lock a newcomer's welcome is
    /// written under: apart, a page arriving between them was told of a leave
    /// first and then given a list with the leaver in it, and showed somebody
    /// who was not there until it next reconnected.
    fn remove(&mut self, pid: u32) -> Option<Conn> {
        let conn = self.guests.remove(&pid)?;
        self.owners.remove(&pid);
        self.passes.remove(&pid);
        let left = ajar_proto::Control::Left {
            participant_id: pid,
        };
        if let Ok(f) =
            ajar_proto::Frame::json(ajar_proto::Channel::Control, ajar_proto::TARGET_ALL, &left)
        {
            let bytes = Bytes::from(f.encode());
            self.send_host(&bytes);
            self.send_all_guests(&bytes);
        }
        Some(conn)
    }

    /// The session is over: everyone in it is told why, and their sockets
    /// close once they have been.
    fn end(&self, notice: &Bytes) {
        for c in self.guests.values() {
            c.tx.finish(notice.clone());
        }
    }

    pub fn send_one(&self, id: u32, bytes: &Bytes) {
        if let Some(c) = self.guests.get(&id) {
            let _ = c.tx.send(bytes.clone());
        } else if let Some(h) = &self.host {
            if h.participant.id == id {
                let _ = h.tx.send(bytes.clone());
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum JoinError {
    /// A second socket claimed to be the host while one is already connected.
    HostTaken,
    /// A claim on an existing session's host place, while its host is away,
    /// without the key the session was opened with.
    NotTheHost,
    /// A guest asked for a session that no host has opened.
    NoSuchSession,
    /// The host sealed the room.
    Locked,
    /// Joining a hosted session as a peer, or the reverse. One session id is
    /// one shape for its whole life.
    WrongShape,
    /// Joining a pad's room as its owner on a sign-in that ended — or ran
    /// out — after the socket was opened and before the room took it in.
    SignedOut,
}

/// Why a host's socket ended, which decides whether the session survives it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostExit {
    /// Ctrl-C, or an explicit close message. Ends the session now.
    Deliberate,
    /// The socket dropped. Starts the grace period.
    Dropped,
}

/// See [`Registry::census`].
#[derive(Debug, Default, serde::Serialize)]
pub struct RoomCensus {
    pub pad_rooms: usize,
    pub pad_people: usize,
    pub sessions: usize,
    pub session_people: usize,
}

#[derive(Default)]
pub struct Registry {
    sessions: DashMap<String, Session>,
}

impl Registry {
    pub fn new() -> Self {
        Self {
            sessions: DashMap::new(),
        }
    }

    /// A host opening a session, or re-opening one whose socket dropped
    /// inside the grace period.
    #[cfg(test)]
    pub fn open(&self, id: &str, tx: Tx) -> Result<(Participant, bool), JoinError> {
        self.open_locked(id, tx, false, ajar_proto::PROTOCOL_VERSION, None)
    }

    /// Open while atomically restoring the host's current admission state.
    #[cfg(test)]
    pub fn open_locked(
        &self,
        id: &str,
        tx: Tx,
        locked: bool,
        protocol: u32,
        host_key: Option<&str>,
    ) -> Result<(Participant, bool), JoinError> {
        self.open_hosted(id, tx, locked, protocol, host_key, &[])
    }

    /// Open, or re-open, a hosted session, restoring in one step everything
    /// about who may come in: the lock, and who was already in — so that no
    /// guest racing back to a restarted relay meets a lock that has not yet
    /// heard of them.
    pub fn open_hosted(
        &self,
        id: &str,
        tx: Tx,
        locked: bool,
        protocol: u32,
        host_key: Option<&str>,
        admitted: &[String],
    ) -> Result<(Participant, bool), JoinError> {
        let mut created = false;
        let mut entry = self.sessions.entry(id.to_string()).or_insert_with(|| {
            created = true;
            Session::new(Shape::Hosted)
        });
        if entry.shape != Shape::Hosted {
            return Err(JoinError::WrongShape);
        }
        let presented = host_key.map(|k| Sha256::digest(k.as_bytes()).to_vec());
        // A host already connected, as far as the relay can tell. The socket
        // may be dead without either end having been told — a laptop closed on
        // one network and opened on another — and the agent, reconnecting, was
        // refused as `host_taken` and quit, ending every terminal. The agent
        // that opened the session proves it with the session's key, and takes
        // its place back from the stale socket. Anyone else is still refused.
        let mut replaced = false;
        if let Some(stale) = &entry.host {
            let owner = entry.host_key.is_some() && presented.as_ref() == entry.host_key.as_ref();
            if !owner {
                return Err(JoinError::HostTaken);
            }
            stale.tx.close();
            entry.host = None;
            replaced = true;
        }
        // The host's place, while its host is away, is the opener's alone.
        // It used to be anybody's who asked first: every guest knows the
        // session's name, and a guest that claimed the host role in the 45 s
        // after a dropped socket was welcomed as the host coming back — able
        // to send the other guests whatever it liked, sealed with the key they
        // all share — while the real agent, back a moment later, was told the
        // place was taken and quit. A session an older agent opened, without
        // a key, keeps the old behaviour.
        if created {
            entry.host_key = presented;
        } else if let Some(expected) = &entry.host_key {
            if presented.as_ref() != Some(expected) {
                return Err(JoinError::NotTheHost);
            }
        }
        let resumed = entry.host_left_at.take().is_some() || replaced;
        // The agent supplies this on every handshake. That restores the
        // admission boundary after a relay restart, before any guest can race
        // through a later Lock control frame.
        entry.locked = locked;
        // Recorded on every handshake for the same reason as the lock: after a
        // relay restart a guest must still learn which version it is talking to.
        entry.host_protocol = protocol;
        // Only for a session this relay does not know. One it kept, it let
        // everybody in to itself, and knows who was kicked; what the agent
        // vouches for is what its guests told it, and one who had told it a
        // second secret got back into a locked session with that, kicked, the
        // next time the agent reconnected.
        if created {
            entry.admitted = admitted
                .iter()
                .filter_map(|h| decode_hex(h))
                .take(MAX_ADMITTED)
                .collect();
        }
        let participant = Participant {
            id: 1,
            role: Role::Host,
        };
        entry.host = Some(Conn {
            participant: participant.clone(),
            tx,
        });
        Ok((participant, resumed))
    }

    /// A guest joining. Allowed while the host is away — they will see the
    /// away state and their terminals reattach when it returns.
    #[cfg(test)]
    pub fn join(&self, id: &str, tx: Tx) -> Result<Participant, JoinError> {
        self.join_with(id, tx, None)
    }

    /// A guest joining with the secret its page keeps, if it has one. A
    /// locked session takes back anyone it has let in before — it used to
    /// shut out its own guests at their first blip, though "people already in
    /// stay" is what locking promises.
    pub fn join_with(
        &self,
        id: &str,
        tx: Tx,
        resume: Option<&str>,
    ) -> Result<Participant, JoinError> {
        let mut entry = self.sessions.get_mut(id).ok_or(JoinError::NoSuchSession)?;
        if entry.shape != Shape::Hosted {
            return Err(JoinError::WrongShape);
        }
        let pass = resume.map(|r| Sha256::digest(r.as_bytes()).to_vec());
        if entry.locked && !pass.as_ref().is_some_and(|p| entry.admitted.contains(p)) {
            return Err(JoinError::Locked);
        }
        let pid = entry.take_id();
        if let Some(pass) = pass {
            if entry.admitted.len() < MAX_ADMITTED {
                entry.admitted.insert(pass.clone());
            }
            entry.passes.insert(pid, pass);
        }
        let participant = Participant {
            id: pid,
            role: Role::Guest,
        };
        entry.guests.insert(
            pid,
            Conn {
                participant: participant.clone(),
                tx,
            },
        );
        Ok(participant)
    }

    /// A browser joining a peer session, creating it if this is the first one.
    ///
    /// Unlike `join`, there is no "no such session" — a name nobody is using
    /// is a name you can start using, which is what makes opening a bare URL
    /// work. Returns whether this call created it, so the caller can meter
    /// creation without metering arrival.
    ///
    /// Nothing here checks whether the caller may *write* to the folder that
    /// name refers to. That is the durable store's business: the relay routes
    /// frames and has never known what they mean.
    ///
    /// `owner` is the sign-in that makes the caller the pad's owner, and
    /// `signed_in` says whether it is still live — asked here, holding the
    /// room's lock, which is the lock signing out takes to close what that
    /// sign-in let in ([`Registry::evict_session`]). Signing out ends the
    /// sign-in first and closes its connections after, so whichever comes
    /// first, no owner is left in: asked before the sign-in ended, the
    /// connection is in the room by the time signing out looks for it; asked
    /// after, it is refused. It was only checked at the socket's upgrade, and
    /// a socket that signed out between its upgrade and its hello came in as
    /// owner after signing out had already closed everything it could see
    /// (audit B06).
    pub fn join_peer_checked(
        &self,
        id: &str,
        tx: Tx,
        owner: Option<SessionKey>,
        signed_in: impl FnOnce(&[u8]) -> bool,
    ) -> Result<(Participant, bool), JoinError> {
        let entry = self.sessions.entry(id.to_string());
        // Before anything is made, so a refusal leaves no empty room behind.
        if owner.as_deref().is_some_and(|key| !signed_in(key)) {
            return Err(JoinError::SignedOut);
        }
        let mut created = false;
        let mut entry = entry.or_insert_with(|| {
            created = true;
            Session::new(Shape::Peer)
        });
        if entry.shape != Shape::Peer {
            return Err(JoinError::WrongShape);
        }
        let pid = entry.take_id();
        let participant = Participant {
            id: pid,
            role: Role::Peer,
        };
        entry.guests.insert(
            pid,
            Conn {
                participant: participant.clone(),
                tx,
            },
        );
        if let Some(key) = owner {
            entry.owners.insert(pid, key);
        }
        Ok((participant, created))
    }

    /// [`Registry::join_peer_checked`] with a sign-in taken as live, for the
    /// tests of everything else about a room.
    #[cfg(test)]
    pub fn join_peer(
        &self,
        id: &str,
        tx: Tx,
        owner: Option<SessionKey>,
    ) -> Result<(Participant, bool), JoinError> {
        self.join_peer_checked(id, tx, owner, |_| true)
    }

    /// Close one peer's connection after telling it why, as
    /// [`Registry::evict_session`] closes every one a sign-in made: the
    /// sign-in that made this one owner has run out. It reconnects and is let
    /// in on what it holds without it. True if it was still here.
    pub fn evict_peer(&self, id: &str, pid: u32, notice: Vec<u8>) -> bool {
        let Some(mut s) = self.sessions.get_mut(id) else {
            return false;
        };
        match s.remove(pid) {
            Some(conn) => {
                conn.tx.finish(notice);
                true
            }
            None => false,
        }
    }

    /// Whether an agent's session is open under this name: its room is that
    /// session's for as long as it lasts, so a pad made there could not have it.
    pub fn hosted(&self, id: &str) -> bool {
        self.sessions
            .get(id)
            .is_some_and(|s| s.shape == Shape::Hosted)
    }

    /// True when this id is already in use, whatever its shape.
    pub fn exists(&self, id: &str) -> bool {
        self.sessions.contains_key(id)
    }

    /// A guest's or a peer's socket ended. If it was still theirs, they have
    /// left, and the others hear so; one already put out has nothing left to
    /// take with it, and its number may be somebody else's by now.
    ///
    /// A guest's secret stays admitted: leaving is not being kicked, and a
    /// blip looks exactly like leaving. A peer session goes when its last
    /// peer does — there is no grace period, because there is nothing running
    /// to come back to and the files are not kept here. Whether it was the
    /// last is asked as the session is removed: asked before, somebody who
    /// came in between lost the room they had just been let into.
    pub fn leave(&self, id: &str, participant: &Participant, tx: &Tx) {
        if let Some(mut s) = self.sessions.get_mut(id) {
            if s.holds(participant, tx) {
                s.remove(participant.id);
            }
        }
        self.sessions
            .remove_if(id, |_, s| s.shape == Shape::Peer && s.is_empty());
    }

    /// Close every peer in a pad's room — or every one but its owners — after
    /// telling them why. They reconnect and are let in on what they hold now:
    /// a link that was revoked, or a setting that changed, takes effect for
    /// people already inside rather than only for the next to arrive.
    pub fn evict_peers(&self, id: &str, everyone: bool, notice: Vec<u8>) -> usize {
        let notice = Bytes::from(notice);
        let Some(mut s) = self.sessions.get_mut(id) else {
            return 0;
        };
        if s.shape != Shape::Peer {
            return 0;
        }
        let leaving: Vec<u32> = s
            .guests
            .keys()
            .copied()
            .filter(|pid| everyone || !s.owners.contains_key(pid))
            .collect();
        for pid in &leaving {
            if let Some(conn) = s.remove(*pid) {
                conn.tx.finish(notice.clone());
            }
        }
        leaving.len()
    }

    /// Close every room connection a sign-in made someone owner on, after
    /// telling them why: signed out, the role it gave is over. They reconnect
    /// and are let in on what they hold without it.
    pub fn evict_session(&self, key: &[u8], notice: Vec<u8>) -> usize {
        let notice = Bytes::from(notice);
        let mut closed = 0;
        for mut s in self.sessions.iter_mut() {
            let leaving: Vec<u32> = s
                .owners
                .iter()
                .filter(|(_, k)| k.as_slice() == key)
                .map(|(pid, _)| *pid)
                .collect();
            for pid in leaving {
                if let Some(conn) = s.remove(pid) {
                    conn.tx.finish(notice.clone());
                    closed += 1;
                }
            }
        }
        closed
    }

    /// Who is here right now, for the operator's view: pad rooms and the
    /// people in them, and hosted sessions with their hosts and guests.
    pub fn census(&self) -> RoomCensus {
        let mut c = RoomCensus::default();
        for s in self.sessions.iter() {
            let counted = |conn: &Conn| !s.uncounted.contains(&conn.participant.id);
            let guests = s.guests.values().filter(|g| counted(g)).count();
            match s.shape {
                Shape::Peer => {
                    c.pad_rooms += 1;
                    c.pad_people += guests;
                }
                Shape::Hosted => {
                    c.sessions += 1;
                    c.session_people += guests + usize::from(s.host.as_ref().is_some_and(counted));
                }
            }
        }
        c
    }

    /// Leave `participant` out of the census: somebody here for a check.
    pub fn uncount(&self, id: &str, participant: u32) {
        if let Some(mut s) = self.sessions.get_mut(id) {
            s.uncounted.insert(participant);
        }
    }

    /// A frame to everyone in a pad's room, from nobody in it: the relay's
    /// own word that the pad changed by a write no page made
    /// (http_files.rs). Only a pad's room — an id that is a hosted session's
    /// is somebody's machine, and is told nothing.
    pub fn tell_peers(&self, id: &str, bytes: &Bytes) {
        if let Some(s) = self.sessions.get(id) {
            if s.shape == Shape::Peer {
                s.send_all_guests(bytes);
            }
        }
    }

    pub fn with<R>(&self, id: &str, f: impl FnOnce(&Session) -> R) -> Option<R> {
        self.sessions.get(id).map(|s| f(&s))
    }

    /// Whether this socket is still the one the session knows `participant`
    /// by. Kicking removes the entry first, so the next frame from the old
    /// socket closes it without granting one last action; and a replaced host
    /// socket keeps the host's id, and must not keep speaking with it.
    pub fn holds(&self, id: &str, participant: &Participant, tx: &Tx) -> bool {
        self.sessions
            .get(id)
            .is_some_and(|s| s.holds(participant, tx))
    }

    /// Seal or unseal a session. Returns the new state, or `None` if the
    /// session has gone.
    pub fn set_locked(&self, id: &str, locked: bool) -> Option<bool> {
        let mut s = self.sessions.get_mut(id)?;
        s.locked = locked;
        Some(locked)
    }

    /// Accept a sealed snapshot, or say why not.
    ///
    /// Refusing loudly matters more than it looks: a store that silently kept
    /// the first 25MB would hand guests a workspace that is quietly missing
    /// files, which is worse than having none at all.
    pub fn offer_snapshot(&self, id: &str, bytes: u64, files: u32) -> Result<(), String> {
        if bytes > MAX_SNAPSHOT_BYTES {
            return Err(format!(
                "{:.1} MB is over the {} MB limit",
                bytes as f64 / (1024.0 * 1024.0),
                MAX_SNAPSHOT_BYTES / (1024 * 1024)
            ));
        }
        if files > MAX_SNAPSHOT_FILES {
            return Err(format!(
                "{files} files is over the {MAX_SNAPSHOT_FILES} file limit"
            ));
        }
        if self.sessions.get(id).is_none() {
            return Err("no such session".into());
        }
        Ok(())
    }

    pub fn put_snapshot(&self, id: &str, sealed: Vec<u8>, files: u32) {
        if let Some(mut s) = self.sessions.get_mut(id) {
            s.snapshot = Some(Snapshot { sealed, files });
        }
    }

    pub fn snapshot(&self, id: &str) -> Option<(Vec<u8>, u32)> {
        self.sessions
            .get(id)
            .and_then(|s| s.snapshot.as_ref().map(|n| (n.sealed.clone(), n.files)))
    }

    pub fn clear_snapshot(&self, id: &str) {
        if let Some(mut s) = self.sessions.get_mut(id) {
            s.snapshot = None;
        }
    }

    /// Revoke membership and close the participant's socket after a final
    /// control notice has drained.
    pub fn kick_guest(&self, id: &str, pid: u32, notice: Vec<u8>) -> bool {
        let conn = self.sessions.get_mut(id).and_then(|mut s| {
            // Out for good: their secret no longer gets them back in.
            if let Some(pass) = s.passes.remove(&pid) {
                s.admitted.remove(&pass);
            }
            s.remove(pid)
        });
        let Some(conn) = conn else { return false };
        conn.tx.finish(notice);
        true
    }

    /// The host's socket ended — if it is still the host's socket. One that
    /// was replaced by the agent reconnecting says nothing about the session,
    /// and `false` is returned for it. `Deliberate` tears the session down
    /// now; `Dropped` starts the grace period and tells guests to hold on.
    pub fn host_gone_from(&self, id: &str, why: HostExit, notice: &[u8], tx: &Tx) -> bool {
        self.host_gone_if(id, why, notice, |s| {
            s.host.as_ref().is_some_and(|h| h.tx.same(tx))
        })
    }

    /// The host gone, whichever socket it was on.
    #[cfg(test)]
    pub fn host_gone(&self, id: &str, why: HostExit, notice: &[u8]) {
        self.host_gone_if(id, why, notice, |_| true);
    }

    /// Whether it is still so is asked under the lock the change is made
    /// under: an agent reconnecting between the two was marked away, or had
    /// its session removed, by the end of the socket it had just replaced.
    fn host_gone_if(
        &self,
        id: &str,
        why: HostExit,
        notice: &[u8],
        still: impl Fn(&Session) -> bool,
    ) -> bool {
        let notice = &Bytes::copy_from_slice(notice);
        match why {
            HostExit::Deliberate => match self.sessions.remove_if(id, |_, s| still(s)) {
                Some((_, session)) => {
                    session.end(notice);
                    true
                }
                None => false,
            },
            HostExit::Dropped => match self.sessions.get_mut(id) {
                Some(mut s) if still(&s) => {
                    s.host = None;
                    s.host_left_at = Some(Instant::now());
                    s.send_all_guests(notice);
                    true
                }
                _ => false,
            },
        }
    }

    /// Removes sessions whose host never came back. Returns the ids reaped so
    /// the caller can log them.
    pub fn reap(&self, grace: Duration, notice: &[u8]) -> Vec<String> {
        let notice = &Bytes::copy_from_slice(notice);
        let expired = |s: &Session| s.host_left_at.is_some_and(|t| t.elapsed() > grace);
        let mut ids: Vec<String> = self
            .sessions
            .iter()
            .filter(|s| expired(s))
            .map(|s| s.key().clone())
            .collect();
        // Asked again as each is removed: a host may have come back since.
        ids.retain(|id| match self.sessions.remove_if(id, |_, s| expired(s)) {
            Some((_, session)) => {
                session.end(notice);
                true
            }
            None => false,
        });
        ids
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tx() -> (Tx, crate::outbox::Drain) {
        crate::outbox::channel()
    }

    // ---- the host's place --------------------------------------------

    #[test]
    fn only_the_opener_comes_back_into_an_away_hosts_place() {
        // A guest knows the session's name from the link. With the host's
        // socket down, claiming the host role used to be enough to be
        // welcomed as the host coming back.
        let r = Registry::new();
        let (a, _ra) = tx();
        r.open_locked(
            "s",
            a,
            false,
            ajar_proto::PROTOCOL_VERSION,
            Some("the-agents-key"),
        )
        .unwrap();
        r.host_gone("s", HostExit::Dropped, b"");
        let (b, _rb) = tx();
        assert_eq!(
            r.open_locked("s", b, false, ajar_proto::PROTOCOL_VERSION, None)
                .err(),
            Some(JoinError::NotTheHost),
            "no key"
        );
        let (c, _rc) = tx();
        assert_eq!(
            r.open_locked("s", c, false, ajar_proto::PROTOCOL_VERSION, Some("a-guess"))
                .err(),
            Some(JoinError::NotTheHost),
            "the wrong key"
        );
        let (d, _rd) = tx();
        let (host, resumed) = r
            .open_locked(
                "s",
                d,
                false,
                ajar_proto::PROTOCOL_VERSION,
                Some("the-agents-key"),
            )
            .unwrap();
        assert!(
            resumed && host.id == 1,
            "the opener comes back as the host it was"
        );
    }

    #[test]
    fn the_opener_takes_its_place_back_from_its_own_stale_socket() {
        let r = Registry::new();
        let (stale, stale_rx) = tx();
        r.open_locked(
            "s",
            stale.clone(),
            false,
            ajar_proto::PROTOCOL_VERSION,
            Some("k"),
        )
        .unwrap();
        let (guess, _rg) = tx();
        assert_eq!(
            r.open_locked(
                "s",
                guess,
                false,
                ajar_proto::PROTOCOL_VERSION,
                Some("nope")
            )
            .err(),
            Some(JoinError::HostTaken),
            "anyone else is still refused while a host is connected"
        );
        let (fresh, _rf) = tx();
        let (host, resumed) = r
            .open_locked(
                "s",
                fresh.clone(),
                false,
                ajar_proto::PROTOCOL_VERSION,
                Some("k"),
            )
            .unwrap();
        assert!(resumed && host.id == 1);
        assert!(stale_rx.is_closed(), "the stale socket is closed");
        assert!(
            !r.holds("s", &host, &stale),
            "and no longer speaks as the host"
        );
        assert!(r.holds("s", &host, &fresh));
        // Its end, when it comes, is not the host leaving.
        r.host_gone_from("s", HostExit::Dropped, b"", &stale);
        assert!(
            r.holds("s", &host, &fresh),
            "the new socket is still the host"
        );
        assert_eq!(r.with("s", |s| s.host_left_at.is_none()), Some(true));
    }

    #[test]
    fn a_session_opened_without_a_key_cannot_be_taken_over_while_connected() {
        let r = Registry::new();
        let (a, _ra) = tx();
        r.open_locked("old", a, false, ajar_proto::PROTOCOL_VERSION, None)
            .unwrap();
        let (b, _rb) = tx();
        assert_eq!(
            r.open_locked("old", b, false, ajar_proto::PROTOCOL_VERSION, None)
                .err(),
            Some(JoinError::HostTaken)
        );
    }

    #[test]
    fn a_locked_session_takes_back_its_own_guests_and_nobody_else() {
        let r = Registry::new();
        let (h, _rh) = tx();
        r.open("s", h).unwrap();
        let (a, _ra) = tx();
        let ana = r.join_with("s", a.clone(), Some("ana-secret")).unwrap();
        r.set_locked("s", true);
        r.leave("s", &ana, &a); // a blip
        let (b, _rb) = tx();
        assert!(
            r.join_with("s", b, Some("ana-secret")).is_ok(),
            "ana is back"
        );
        let (c, _rc) = tx();
        assert_eq!(
            r.join_with("s", c, Some("a-guess")).err(),
            Some(JoinError::Locked)
        );
        let (d, _rd) = tx();
        assert_eq!(r.join_with("s", d, None).err(), Some(JoinError::Locked));
    }

    #[test]
    fn a_kicked_guest_is_not_taken_back() {
        let r = Registry::new();
        let (h, _rh) = tx();
        r.open("s", h).unwrap();
        let (a, _ra) = tx();
        let bo = r.join_with("s", a, Some("bo-secret")).unwrap();
        r.set_locked("s", true);
        assert!(r.kick_guest("s", bo.id, Vec::new()));
        let (b, _rb) = tx();
        assert_eq!(
            r.join_with("s", b, Some("bo-secret")).err(),
            Some(JoinError::Locked)
        );
    }

    #[test]
    fn a_restarted_relay_learns_who_was_in_from_the_host() {
        // The agent re-opens a locked session with the hashes of its guests'
        // secrets; they get back in, a stranger does not.
        let r = Registry::new();
        let (h, _rh) = tx();
        let hash: String = Sha256::digest(b"ana-secret")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        r.open_hosted(
            "s",
            h,
            true,
            ajar_proto::PROTOCOL_VERSION,
            Some("k"),
            &[hash, "not hex".into()],
        )
        .unwrap();
        let (a, _ra) = tx();
        assert!(r.join_with("s", a, Some("ana-secret")).is_ok());
        let (b, _rb) = tx();
        assert_eq!(
            r.join_with("s", b, Some("someone-else")).err(),
            Some(JoinError::Locked)
        );
    }

    #[test]
    fn a_session_opened_without_a_key_resumes_as_it_always_did() {
        // An agent from before the key: its sessions keep working.
        let r = Registry::new();
        let (a, _ra) = tx();
        r.open_locked("old", a, false, ajar_proto::PROTOCOL_VERSION, None)
            .unwrap();
        r.host_gone("old", HostExit::Dropped, b"");
        let (b, _rb) = tx();
        assert!(r
            .open_locked("old", b, false, ajar_proto::PROTOCOL_VERSION, None)
            .is_ok());
    }

    // ---- peer sessions ----------------------------------------------

    #[test]
    fn a_check_in_a_room_is_there_and_not_one_of_the_people_online() {
        // The live checks join pads' rooms as people do, and the usage counts'
        // peak of people online took them for people (usage::is_check).
        let r = Registry::new();
        let (a, _ra) = tx();
        let (b, _rb) = tx();
        let (person, _) = r.join_peer("pad", a, None).unwrap();
        let (check, _) = r.join_peer("pad", b, None).unwrap();
        assert_eq!(r.census().pad_people, 2);
        r.uncount("pad", check.id);
        let census = r.census();
        assert_eq!(
            (census.pad_rooms, census.pad_people),
            (1, 1),
            "the room is still there"
        );
        r.with("pad", |s| {
            assert!(s.guests.contains_key(&check.id) && s.guests.contains_key(&person.id))
        })
        .unwrap();
        // A hosted session's host is left out the same way.
        let (h, _rh) = tx();
        let host = r
            .open_locked("session", h, false, ajar_proto::PROTOCOL_VERSION, None)
            .unwrap();
        assert_eq!(r.census().session_people, 1);
        r.uncount("session", host.0.id);
        assert_eq!(r.census().session_people, 0);
    }

    #[test]
    fn signing_out_closes_only_the_owner_connections_that_sign_in_made() {
        // Owner is the one role a room hands out from a sign-in, and it was
        // checked once, at the door: signed out, a page kept editing as owner
        // until its socket happened to drop.
        let r = Registry::new();
        let (a, _ra) = tx();
        let (b, _rb) = tx();
        let (c, _rc) = tx();
        let (here, _) = r.join_peer("pad", a, Some(b"laptop".to_vec())).unwrap();
        let (there, _) = r.join_peer("pad", b, Some(b"phone".to_vec())).unwrap();
        let (guest, _) = r.join_peer("pad", c, None).unwrap();
        assert_eq!(r.evict_session(b"laptop", Vec::new()), 1);
        let left = r
            .with("pad", |s| {
                (
                    s.guests.contains_key(&here.id),
                    s.guests.contains_key(&there.id),
                    s.guests.contains_key(&guest.id),
                    s.owners.contains_key(&here.id),
                )
            })
            .unwrap();
        assert_eq!(
            left,
            (false, true, true, false),
            "only the laptop's owner page goes"
        );
        assert_eq!(r.evict_session(b"laptop", Vec::new()), 0, "and only once");
    }

    #[test]
    fn an_owner_on_a_sign_in_that_ended_is_not_let_in() {
        // Audit B06: the sign-in was asked about at the socket's upgrade and
        // not as the room took the socket in, so one that signed out between
        // the two came in as owner after signing out had closed the rest.
        let r = Registry::new();
        let (a, _ra) = tx();
        let asked = std::cell::Cell::new(None);
        let refused = r.join_peer_checked("pad", a, Some(b"laptop".to_vec()), |key| {
            asked.set(Some(key.to_vec()));
            false
        });
        assert_eq!(refused.err(), Some(JoinError::SignedOut));
        assert_eq!(asked.take().as_deref(), Some(&b"laptop"[..]));
        assert!(!r.exists("pad"), "a refusal left an empty room behind");
        // Nobody else's sign-in is asked about.
        let (b, _rb) = tx();
        r.join_peer_checked("pad", b, None, |_| panic!("asked about no sign-in"))
            .unwrap();

        // And one let in goes on its own when its sign-in runs out.
        let (c, _rc) = tx();
        let (owner, _) = r
            .join_peer_checked("pad", c, Some(b"phone".to_vec()), |_| true)
            .unwrap();
        assert!(r.evict_peer("pad", owner.id, Vec::new()));
        assert_eq!(
            r.with("pad", |s| (s.guests.len(), s.owners.len())),
            Some((1, 0))
        );
        assert!(!r.evict_peer("pad", owner.id, Vec::new()), "only once");
    }

    #[test]
    fn a_peer_session_starts_the_moment_someone_opens_the_name() {
        // The whole point of the bare URL: a name nobody is using is a name
        // you can start using. There is no "no such session" to hit.
        let r = Registry::new();
        let (a, _ra) = tx();
        let (p, created) = r.join_peer("demowork", a, None).unwrap();
        assert!(created, "the first peer should have created the session");
        assert_eq!(p.role, Role::Peer);
        assert_ne!(p.id, 0, "0 is TARGET_ALL and can never be a participant");
    }

    #[test]
    fn arriving_at_an_existing_peer_session_does_not_report_creation() {
        // The caller meters creation and not arrival, so this flag decides
        // whether opening a shared link costs the visitor's address anything.
        let r = Registry::new();
        let (a, _ra) = tx();
        let (b, _rb) = tx();
        r.join_peer("demowork", a, None).unwrap();
        let (_, created) = r.join_peer("demowork", b, None).unwrap();
        assert!(!created, "the second peer must not look like a creation");
    }

    #[test]
    fn peers_get_distinct_ids() {
        let r = Registry::new();
        let (a, _ra) = tx();
        let (b, _rb) = tx();
        let (first, _) = r.join_peer("s", a, None).unwrap();
        let (second, _) = r.join_peer("s", b, None).unwrap();
        assert_ne!(first.id, second.id);
    }

    #[test]
    fn the_shapes_never_mix() {
        // One name is one kind of session for its whole life. Letting an
        // agent open a name people are already editing in a browser would
        // put two routing rules in one room.
        let r = Registry::new();
        let (a, _ra) = tx();
        r.join_peer("shared", a, None).unwrap();
        let (h, _rh) = tx();
        assert_eq!(r.open("shared", h).err(), Some(JoinError::WrongShape));

        let r2 = Registry::new();
        let (h2, _rh2) = tx();
        r2.open("hosted", h2).unwrap();
        let (p, _rp) = tx();
        assert_eq!(
            r2.join_peer("hosted", p, None).err(),
            Some(JoinError::WrongShape)
        );
    }

    #[test]
    fn a_broadcast_is_one_frame_in_everyone_s_queue_not_a_copy_each() {
        // Review M10: a room of twenty held twenty copies of every frame.
        let r = Registry::new();
        let (a, mut ra) = tx();
        let (b, mut rb) = tx();
        let (c, mut rc) = tx();
        let (me, _) = r.join_peer("s", a, None).unwrap();
        r.join_peer("s", b, None).unwrap();
        r.join_peer("s", c, None).unwrap();
        let frame = Bytes::from(vec![7u8; 64 * 1024]);
        r.with("s", |s| s.send_others(me.id, &frame)).unwrap();
        let (got_b, got_c) = (rb.try_next().unwrap(), rc.try_next().unwrap());
        assert_eq!(got_b.as_ptr(), frame.as_ptr(), "a copy was queued");
        assert_eq!(got_c.as_ptr(), frame.as_ptr(), "a copy was queued");
        assert!(ra.try_next().is_none());
    }

    #[test]
    fn a_broadcast_skips_its_own_sender() {
        // Echoing an update back to whoever made it would read as a second
        // edit to the CRDT layer.
        let r = Registry::new();
        let (a, mut ra) = tx();
        let (b, mut rb) = tx();
        let (me, _) = r.join_peer("s", a, None).unwrap();
        r.join_peer("s", b, None).unwrap();

        r.with("s", |s| {
            s.send_others(me.id, &Bytes::from_static(b"update"))
        })
        .unwrap();
        assert!(rb.try_next().is_some(), "the other peer heard nothing");
        assert!(ra.try_next().is_none(), "the sender got its own frame back");
    }

    #[test]
    fn the_session_goes_when_the_last_peer_does() {
        // Nothing is running and the files live in the durable store, so
        // there is no reason to hold the room open.
        let r = Registry::new();
        let (a, _ra) = tx();
        let (b, _rb) = tx();
        let (first, _) = r.join_peer("s", a.clone(), None).unwrap();
        let (second, _) = r.join_peer("s", b.clone(), None).unwrap();

        r.leave("s", &first, &a);
        assert!(r.exists("s"), "one peer left, the room should stand");
        r.leave("s", &second, &b);
        assert!(!r.exists("s"), "an empty peer session should be forgotten");
    }

    #[test]
    fn a_reaped_host_does_not_take_peer_sessions_with_it() {
        // `reap` walks every session looking for an absent host. A peer
        // session has no host by definition, and must not read as expired.
        let r = Registry::new();
        let (a, _ra) = tx();
        r.join_peer("shared", a, None).unwrap();
        let reaped = r.reap(Duration::from_millis(0), b"gone");
        assert!(
            reaped.is_empty(),
            "a peer session was reaped for having no host: {reaped:?}"
        );
        assert!(r.exists("shared"));
    }

    #[test]
    fn a_second_host_is_refused() {
        let r = Registry::new();
        let (a, _ra) = tx();
        let (b, _rb) = tx();
        r.open("s", a).unwrap();
        assert_eq!(r.open("s", b).err(), Some(JoinError::HostTaken));
    }

    #[test]
    fn a_dropped_host_can_resume_and_guests_survive() {
        let r = Registry::new();
        let (h, _rh) = tx();
        let (g, _rg) = tx();
        r.open("s", h).unwrap();
        r.join("s", g).unwrap();

        r.host_gone("s", HostExit::Dropped, b"away");
        assert_eq!(
            r.with("s", |s| s.guests.len()),
            Some(1),
            "guest was dropped too early"
        );

        let (h2, _rh2) = tx();
        let (_, resumed) = r.open("s", h2).unwrap();
        assert!(resumed, "re-opening after a drop should report a resume");
    }

    #[test]
    fn a_locked_session_refuses_newcomers_but_keeps_everyone_in_it() {
        let r = Registry::new();
        let (h, _rh) = tx();
        let (early, _re) = tx();
        r.open("s", h).unwrap();
        r.join("s", early).unwrap();

        assert_eq!(r.set_locked("s", true), Some(true));
        let (late, _rl) = tx();
        assert_eq!(r.join("s", late).err(), Some(JoinError::Locked));
        assert_eq!(
            r.with("s", |s| s.guests.len()),
            Some(1),
            "locking should not evict anyone already here"
        );

        r.set_locked("s", false);
        let (later, _rr) = tx();
        assert!(
            r.join("s", later).is_ok(),
            "unlocking should let people in again"
        );
    }

    #[test]
    fn a_host_handshake_restores_lock_before_the_first_join() {
        let r = Registry::new();
        let (host, _rh) = tx();
        r.open_locked("s", host, true, ajar_proto::PROTOCOL_VERSION, None)
            .unwrap();
        let (guest, _rg) = tx();
        assert_eq!(r.join("s", guest).err(), Some(JoinError::Locked));
    }

    #[test]
    fn the_hosts_protocol_version_reaches_the_session_for_guests_to_read() {
        // What a guest is told decides whether it can explain a dead session
        // or has to sit in one. An older agent sends no version at all, and
        // the relay must carry that through as "older" rather than as current.
        let r = Registry::new();
        let (old_host, _a) = tx();
        r.open_locked(
            "old",
            old_host,
            false,
            ajar_proto::PROTOCOL_UNVERSIONED,
            None,
        )
        .unwrap();
        assert_eq!(
            r.with("old", |s| s.host_protocol),
            Some(ajar_proto::PROTOCOL_UNVERSIONED)
        );

        let (new_host, _b) = tx();
        r.open_locked("new", new_host, false, ajar_proto::PROTOCOL_VERSION, None)
            .unwrap();
        assert_eq!(
            r.with("new", |s| s.host_protocol),
            Some(ajar_proto::PROTOCOL_VERSION)
        );
    }

    #[test]
    fn a_reconnecting_host_refreshes_its_protocol_version() {
        // The same reason the lock is re-sent on every handshake: after a relay
        // restart the stored value has to come from the agent that is actually
        // connected now, not from whatever opened the session first.
        let r = Registry::new();
        let (first, _a) = tx();
        r.open_locked("s", first, false, ajar_proto::PROTOCOL_UNVERSIONED, None)
            .unwrap();
        r.host_gone("s", HostExit::Dropped, b"");
        let (second, _b) = tx();
        r.open_locked("s", second, false, ajar_proto::PROTOCOL_VERSION, None)
            .unwrap();
        assert_eq!(
            r.with("s", |s| s.host_protocol),
            Some(ajar_proto::PROTOCOL_VERSION)
        );
    }

    #[test]
    fn removing_a_guest_revokes_membership_immediately() {
        let r = Registry::new();
        let (host, _rh) = tx();
        let (guest, _rg) = tx();
        r.open("s", host).unwrap();
        let participant = r.join("s", guest.clone()).unwrap();
        assert!(r.holds("s", &participant, &guest));
        r.leave("s", &participant, &guest);
        assert!(!r.holds("s", &participant, &guest));
    }

    #[test]
    fn a_number_given_again_is_not_the_old_socket_s() {
        // Numbers start again with a session of the same name, and a guest
        // was known by theirs alone: an old socket's frames were the new
        // guest's, and its end put them out.
        let r = Registry::new();
        let (h, _rh) = tx();
        let (old, _ro) = tx();
        r.open("s", h.clone()).unwrap();
        let before = r.join("s", old.clone()).unwrap();
        assert!(r.kick_guest("s", before.id, Vec::new()));
        assert!(r.host_gone_from("s", HostExit::Deliberate, b"", &h));

        let (h, mut rh) = tx();
        let (new, mut rn) = tx();
        r.open("s", h).unwrap();
        let after = r.join("s", new.clone()).unwrap();
        assert_eq!(before.id, after.id);
        assert!(!r.holds("s", &before, &old) && r.holds("s", &after, &new));
        r.leave("s", &before, &old);
        assert!(r.holds("s", &after, &new));
        assert!(
            rh.try_next().is_none() && rn.try_next().is_none(),
            "nobody left"
        );

        // And in a pad's room.
        let (old, _ro) = tx();
        let (before, _) = r.join_peer("pad", old.clone(), None).unwrap();
        assert_eq!(r.evict_peers("pad", true, Vec::new()), 1);
        r.leave("pad", &before, &old);
        assert!(!r.exists("pad"), "a room emptied by its owner stays");
        let (new, _rn) = tx();
        let (after, _) = r.join_peer("pad", new.clone(), None).unwrap();
        assert_eq!(before.id, after.id);
        assert!(!r.holds("pad", &before, &old));
        r.leave("pad", &before, &old);
        assert!(r.holds("pad", &after, &new));
    }

    #[test]
    fn a_host_that_came_back_is_neither_marked_away_nor_reaped() {
        let r = Registry::new();
        let (old, _ro) = tx();
        let key = Some("k");
        let v = ajar_proto::PROTOCOL_VERSION;
        r.open_locked("s", old.clone(), false, v, key).unwrap();
        let (new, _rn) = tx();
        r.open_locked("s", new, false, v, key).unwrap();
        for why in [HostExit::Dropped, HostExit::Deliberate] {
            assert!(!r.host_gone_from("s", why, b"", &old));
        }
        assert!(r.reap(Duration::ZERO, b"").is_empty());
        assert_eq!(r.with("s", |s| s.host_left_at.is_none()), Some(true));
    }

    #[test]
    fn nobody_loses_the_room_they_have_just_come_into() {
        // Asked whether it was empty, or its host still away, and removed
        // after: somebody in between was in a room that no longer existed.
        let r = Registry::new();
        let key = Some("k");
        let v = ajar_proto::PROTOCOL_VERSION;
        std::thread::scope(|s| {
            for _ in 0..4 {
                s.spawn(|| {
                    for _ in 0..5_000 {
                        let (t, _r) = tx();
                        let (me, _) = r.join_peer("pad", t.clone(), None).unwrap();
                        assert!(r.holds("pad", &me, &t), "the last to leave took it");
                        r.leave("pad", &me, &t);
                    }
                });
            }
            let host = s.spawn(|| {
                for _ in 0..5_000 {
                    let (t, _r) = tx();
                    let (me, _) = r.open_locked("s", t.clone(), false, v, key).unwrap();
                    assert!(r.holds("s", &me, &t), "reaped as its host came back");
                    r.host_gone("s", HostExit::Dropped, b"");
                }
            });
            while !host.is_finished() {
                r.reap(Duration::ZERO, b"");
            }
        });
        assert!(!r.exists("pad"));
    }

    #[test]
    fn an_agent_vouches_only_for_a_session_the_relay_does_not_know() {
        // It vouches for what its guests tell it. One who had told it a
        // second secret was kicked, and was back in the locked session with
        // that one the next time the agent reconnected.
        let r = Registry::new();
        let v = ajar_proto::PROTOCOL_VERSION;
        let hash = |secret: &[u8]| -> String {
            Sha256::digest(secret)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };
        let vouched = [hash(b"hers"), hash(b"her-second")];
        let (h, _rh) = tx();
        r.open_hosted("s", h, true, v, Some("k"), &vouched[..1])
            .unwrap();
        let (g, _rg) = tx();
        let guest = r.join_with("s", g, Some("hers")).unwrap();
        assert!(r.kick_guest("s", guest.id, Vec::new()));
        r.host_gone("s", HostExit::Dropped, b"");
        let (h, _rh) = tx();
        r.open_hosted("s", h, true, v, Some("k"), &vouched).unwrap();
        for secret in ["hers", "her-second"] {
            let (g, _rg) = tx();
            assert_eq!(
                r.join_with("s", g, Some(secret)).err(),
                Some(JoinError::Locked),
                "{secret}"
            );
        }
    }

    #[test]
    fn a_session_that_ends_closes_its_guests_once_they_have_heard() {
        let r = Registry::new();
        let (h, _rh) = tx();
        let (g, mut rg) = tx();
        r.open("s", h).unwrap();
        r.join("s", g.clone()).unwrap();
        r.host_gone("s", HostExit::Dropped, b"away");
        assert_eq!(r.reap(Duration::ZERO, b"over").len(), 1);
        assert_eq!(rg.try_next().as_deref(), Some(&b"away"[..]));
        assert_eq!(rg.try_next().as_deref(), Some(&b"over"[..]));
        assert!(g.send(&b"more"[..]).is_err(), "still taking frames");
    }

    #[test]
    fn a_snapshot_is_kept_and_handed_back() {
        let r = Registry::new();
        let (h, _rh) = tx();
        r.open("s", h).unwrap();
        assert!(r.snapshot("s").is_none());

        r.offer_snapshot("s", 10, 1).unwrap();
        r.put_snapshot("s", b"sealed bytes".to_vec(), 3);
        assert_eq!(r.snapshot("s"), Some((b"sealed bytes".to_vec(), 3)));

        r.clear_snapshot("s");
        assert!(
            r.snapshot("s").is_none(),
            "disabling sync should drop the copy"
        );
    }

    #[test]
    fn an_oversized_snapshot_is_refused_on_either_axis() {
        let r = Registry::new();
        let (h, _rh) = tx();
        r.open("s", h).unwrap();

        let too_big = r
            .offer_snapshot("s", MAX_SNAPSHOT_BYTES + 1, 10)
            .unwrap_err();
        assert!(too_big.contains("MB limit"), "{too_big}");

        let too_many = r
            .offer_snapshot("s", 10, MAX_SNAPSHOT_FILES + 1)
            .unwrap_err();
        assert!(too_many.contains("file limit"), "{too_many}");

        assert!(r
            .offer_snapshot("s", MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_FILES)
            .is_ok());
    }

    #[test]
    fn a_snapshot_dies_with_its_session() {
        let r = Registry::new();
        let (h, _rh) = tx();
        r.open("s", h).unwrap();
        r.put_snapshot("s", b"x".to_vec(), 1);
        r.host_gone("s", HostExit::Deliberate, b"bye");
        assert!(
            r.snapshot("s").is_none(),
            "a closed session should keep nothing"
        );
    }

    #[test]
    fn a_deliberate_close_ends_it_immediately() {
        let r = Registry::new();
        let (h, _rh) = tx();
        r.open("s", h).unwrap();
        r.host_gone("s", HostExit::Deliberate, b"bye");
        assert!(
            r.with("s", |_| ()).is_none(),
            "session outlived a deliberate close"
        );
    }

    #[test]
    fn reaping_spares_a_session_still_inside_its_grace() {
        let r = Registry::new();
        let (h, _rh) = tx();
        r.open("s", h).unwrap();
        r.host_gone("s", HostExit::Dropped, b"away");

        assert!(r.reap(Duration::from_secs(60), b"gone").is_empty());
        assert_eq!(
            r.reap(Duration::from_millis(0), b"gone"),
            vec!["s".to_string()]
        );
        assert!(r.with("s", |_| ()).is_none());
    }

    #[test]
    fn a_connected_host_is_never_reaped() {
        let r = Registry::new();
        let (h, _rh) = tx();
        r.open("s", h).unwrap();
        assert!(r.reap(Duration::from_millis(0), b"gone").is_empty());
    }
}
