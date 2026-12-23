//! Socket handling and the whole of the routing layer.
//!
//! The relay parses the 9-byte header and, of payloads, only what it must:
//! the `Hello` handshake, to know where a socket belongs; the control channel;
//! the stored copy's envelope; and the first byte of a pad document message,
//! which says whether a viewer may send it. Everything else is opaque bytes
//! forwarded without inspection.

use std::sync::Arc;

use ajar_proto::{Channel, Control, Frame, Participant, Role, Store, SNAPSHOT_STREAM, TARGET_ALL};
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use tracing::{debug, info, warn};

use crate::outbox::{self, Outbox};
use crate::quota::Kind;
use crate::quota::Quota;
use crate::session::{HostExit, JoinError, Registry, HOST_GRACE, MAX_ADMITTED, MAX_SNAPSHOT_BYTES};

/// How long a socket may stay open without saying hello.
///
/// The quota is charged for a connection only once its hello says what it
/// is, so until then it costs nothing — and with no deadline, a socket that
/// never sent one stayed open for good. Ten seconds is far longer than any
/// client takes; the browser sends its hello the moment the socket opens.
pub const HELLO_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// The largest first frame that is read as a hello.
///
/// A hello is a handful of short strings — a session's name, a pad link's
/// code, a host's key, a guest's resume secret — and, from a host, the hash
/// of every guest it has let in, 64 hex characters each. Those are nearly
/// all of it: the relay keeps [`MAX_ADMITTED`], and this has room for three
/// times as many, so an agent that has met more guests than the relay will
/// remember is not turned away for it. The first frame was bounded only by
/// the 32 MiB any frame may be, and parsed before the quota had seen the
/// connection — and a list of a million empty strings is far bigger parsed
/// than sent.
pub const MAX_HELLO_BYTES: usize = 256 * 1024;

// `"<64 hex>",` is 67 bytes; 4 KiB is more than everything else together.
const _: () = assert!(MAX_HELLO_BYTES > ajar_proto::HEADER_LEN + 4096 + 3 * MAX_ADMITTED * 67);

/// What decides who may join an owned pad's room: the account store, and who
/// the socket's cookie says is signed in.
pub struct Gate {
    pub accounts: Arc<crate::accounts::Accounts>,
    pub user: Option<i64>,
    /// The sign-in `user` came from, as the room remembers an owner by it.
    pub session: Option<crate::session::SessionKey>,
    /// Whether this socket counts among the people online
    /// (`usage::is_check`).
    pub counted: bool,
}

/// The first byte of a pad's doc payload, from `pad/src/peers.ts`: asking for
/// a document's state, and answering that there is none to give. The only
/// things a viewer may send.
const DOC_WANT: u8 = 0x03;
const DOC_NONE: u8 = 0x04;

/// How often every socket is pinged.
const PING_EVERY: std::time::Duration = std::time::Duration::from_secs(20);
/// Silence for this long — pongs count — and the socket is gone.
const SILENT_FOR: std::time::Duration = std::time::Duration::from_secs(60);
/// The slowest a socket may take a frame and be waited for, in bytes a second:
/// half a megabit. A ping waits behind the frame being written, so a guest on
/// a slow line, taking the 25 MB copy of a folder, had nothing to answer for
/// longer than [`SILENT_FOR`] and was cut off part way through — then came
/// back, asked again, and was cut off again.
const SLOWEST: u64 = 64 * 1024;
/// How long a write may take before it finishing says the other end is there:
/// it waited for room, and there is room because that end took something.
const WAITED: std::time::Duration = std::time::Duration::from_secs(1);
/// How long a socket the relay has finished with is given to hear why, and to
/// answer the Close.
pub const LAST_WORD: std::time::Duration = std::time::Duration::from_secs(10);

/// The longest a session's name may be. An agent makes one of some twenty
/// characters, and a pad's is at most `pad::MAX_NAME`.
const MAX_SESSION_NAME: usize = 128;

/// Whether this could name a session: what a link's path can carry, for an
/// agent's sessions and pads alike. A name is a key here and is written in
/// the journal, and it was whatever a hello said, up to all of
/// [`MAX_HELLO_BYTES`] — a line break in one wrote a line of its own there.
fn names_a_session(name: &str) -> bool {
    (1..=MAX_SESSION_NAME).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// What a socket's writer is at, for the side that listens for silence.
#[derive(Default)]
struct Writing {
    /// The write under way: since when, and how many bytes.
    now: Option<(tokio::time::Instant, usize)>,
    /// When one that had to wait last finished.
    finished: Option<tokio::time::Instant>,
}

impl Writing {
    /// When a socket last heard from at `heard` is gone, if it goes on saying
    /// nothing. Later while a large frame is going to it, by what that takes
    /// at [`SLOWEST`] — so one that has stopped reading is still let go.
    fn gone_at(&self, heard: tokio::time::Instant) -> tokio::time::Instant {
        let quiet = self.finished.map_or(heard, |f| f.max(heard)) + SILENT_FOR;
        match self.now {
            Some((since, bytes)) => {
                let allowed = std::time::Duration::from_secs(bytes as u64 / SLOWEST);
                quiet.max(since + SILENT_FOR + allowed)
            }
            None => quiet,
        }
    }
}

/// What a pad page is sent with every ping, which a browser answers but
/// never shows a page. A page hears it, so it can tell a socket that has
/// gone quiet from a room where nobody is typing: on a half-open connection
/// — a laptop that slept, a NAT that forgot it — the page said "2 here" and
/// saw nothing for minutes (review of 28 October). A guest's page is sent it
/// too since December. Not an agent, whose `Control` has no such message.
const BEAT: &str = r#"{"t":"beat"}"#;

fn viewer_may_send(frame: &Frame) -> bool {
    frame.channel == Channel::Doc
        && matches!(frame.payload.first(), Some(&DOC_WANT) | Some(&DOC_NONE))
}

pub async fn handle(
    socket: WebSocket,
    registry: Arc<Registry>,
    quota: Arc<Quota>,
    caller: std::net::IpAddr,
    gate: Gate,
) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = outbox::channel();
    // Set once this socket turns out to be a page's (`BEAT`).
    let beats = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let beating = beats.clone();
    let writing = Arc::new(parking_lot::Mutex::new(Writing::default()));
    let written = writing.clone();

    // Everything written to this socket goes through one task, so the routing
    // side never blocks on a slow reader. The queue behind it is bounded:
    // `next` returns `None` once this connection has fallen too far behind,
    // which ends the task and closes the socket.
    let mut writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(PING_EVERY);
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ping.tick().await;
        loop {
            tokio::select! {
                bytes = rx.next() => {
                    let Some(bytes) = bytes else { break };
                    let began = tokio::time::Instant::now();
                    written.lock().now = Some((began, bytes.len()));
                    let sent = sink.send(Message::Binary(bytes)).await;
                    let mut written = written.lock();
                    written.now = None;
                    if began.elapsed() >= WAITED {
                        written.finished = Some(tokio::time::Instant::now());
                    }
                    if sent.is_err() {
                        break;
                    }
                }
                // Asked, so that a socket dead without either end being told
                // is noticed: anything that answers, browsers and agents
                // alike, answers a ping.
                _ = ping.tick() => {
                    if sink.send(Message::Ping(Default::default())).await.is_err() {
                        break;
                    }
                    if beating.load(std::sync::atomic::Ordering::Relaxed) {
                        let beat = Frame {
                            channel: Channel::Control,
                            stream_id: 0,
                            target: TARGET_ALL,
                            payload: BEAT.as_bytes().to_vec(),
                        };
                        if sink.send(Message::Binary(Bytes::from(beat.encode()))).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
        let _ = sink.close().await;
    });

    // ---- handshake ------------------------------------------------------
    //
    // Refusals go out through the writer task, so it has to be allowed to
    // drain before the socket goes away. Aborting it here — which is what
    // this used to do — threw the explanation away and every refusal looked
    // like a timeout to whoever was trying to join.
    macro_rules! refuse {
        ($code:expr, $message:expr) => {{
            send_error(&tx, $code, $message);
            drop(tx);
            let _ = writer.await;
            return;
        }};
    }

    let hello = match tokio::time::timeout(HELLO_TIMEOUT, first_frame(&mut stream)).await {
        Ok(First::Frame(f)) => f,
        Ok(First::TooBig(bytes)) => {
            debug!(%caller, bytes, "a first frame too big to be a hello; refused unread");
            refuse!(
                "hello_too_big",
                "the first frame is far too big to be a hello"
            )
        }
        Ok(First::Gone) => {
            writer.abort();
            return;
        }
        Err(_) => {
            debug!(%caller, "no hello within {HELLO_TIMEOUT:?}; closing");
            writer.abort();
            return;
        }
    };

    let (session_id, role, locked, protocol, code, host_key, resume, admitted) =
        match hello.parse_json::<Control>() {
            Ok(Control::Hello {
                session,
                role,
                locked,
                protocol,
                code,
                host_key,
                resume,
                admitted,
            }) => (
                session, role, locked, protocol, code, host_key, resume, admitted,
            ),
            _ => refuse!("expected_hello", "first frame must be a hello"),
        };

    // Every connection is charged to something. It used to be only the
    // ones that *created* a session — guests were exempt outright and peers
    // were exempt whenever the name already existed, which is every pad after
    // the first visit. One address could therefore hold unlimited sockets, each
    // with an 8 MiB outbox allowance, and the quota never saw them.
    //
    // A peer is a join whether or not anybody is in the room yet. The first
    // one in was charged as opening a session, and eight of those to an
    // address meant the ninth pupil in a class with a pad of their own got no
    // live room. What an opening is held to eight for, a pad's room does not
    // cost: no copy of a folder, no name kept after everyone has gone.
    let kind = match role {
        // A host coming back to a session that is still here is not a new
        // session. Counted as one, a flaky network ran an agent into the
        // limit in about forty seconds, and it quit.
        Role::Host if registry.exists(&session_id) => Kind::Join,
        Role::Host => Kind::Open,
        Role::Guest | Role::Peer => Kind::Join,
    };
    // Held for the life of this connection; releases on every exit path,
    // including the refusals below.
    let _slot = match quota.claim(caller, std::time::Instant::now(), kind) {
        Ok(slot) => slot,
        Err(denied) => {
            warn!(%caller, ?kind, "refused: {}", denied.message());
            refuse!("rate_limited", denied.message());
        }
    };
    if !names_a_session(&session_id) {
        refuse!("bad_name", "that is not a session's name");
    }

    // A pad that belongs to an account decides who comes into its room, and
    // as what. Every peer used to be equal and a browser applied whatever
    // another sent, so view-only would have been a rule the viewer's own page
    // kept — the mistake the read-only fix of 2 October undid for ajar. An
    // anonymous pad has no row and everyone edits, as it always has.
    let (mut viewer, mut owner) = (false, None);
    // What the lookup below let this socket in as, to be asked again.
    let mut granted = None;
    // A pad that belongs to an account is only ever a peer room. A hosted
    // session opened under its name first would take the name, and the
    // pad's own people would be refused as the wrong shape for as long as it
    // was held — anyone who knew the name could keep a private pad's room shut.
    //
    // A lookup that fails refuses, on either path: nothing is let in on an
    // answer nobody had (audit B01). Read as no row, it opened a private
    // pad's room to anyone, as an editor.
    if role != Role::Peer {
        let accounts = gate.accounts.clone();
        let name = session_id.clone();
        let owned = crate::http_accounts::blocking(move || {
            accounts
                .access(&name, None, None)
                .map(|a| a.owner.is_some() || a.deleted)
        })
        .await;
        match owned {
            Ok(false) => {}
            Ok(true) => refuse!("wrong_shape", "that name belongs to a pad"),
            Err(e) => {
                warn!(session = %session_id, error = %e.message(), "could not look up whether a name is an owned pad's; refused");
                refuse!("unavailable", crate::http_accounts::UNCHECKED.1)
            }
        }
    }
    if role == Role::Peer {
        let accounts = gate.accounts.clone();
        let (name, user, presented) = (session_id.clone(), gate.user, code.clone());
        let access = crate::http_accounts::blocking(move || {
            accounts.access(&name, user, presented.as_deref())
        })
        .await;
        let access = match access {
            Ok(access) => access,
            Err(e) => {
                warn!(session = %session_id, error = %e.message(), "could not look up who may join a pad's room; refused");
                refuse!("unavailable", crate::http_accounts::UNCHECKED.1)
            }
        };
        if access.deleted {
            refuse!("gone", "this pad was deleted by its owner");
        }
        granted = Some(access.role);
        match access.role {
            crate::accounts::Role::None => refuse!("private", "this pad is private"),
            crate::accounts::Role::Viewer => viewer = true,
            // Owner only ever comes from a sign-in, so there is one to name.
            crate::accounts::Role::Owner => owner = gate.session.clone(),
            crate::accounts::Role::Editor => {}
        }
    }

    // How long the sign-in that makes this socket the pad's owner has left,
    // asked as the room takes it in. An owner is one for that long and no
    // longer (see the routing loop below).
    let mut signed_in_for = None;
    let joined = match role {
        Role::Host => registry.open_hosted(
            &session_id,
            tx.clone(),
            locked,
            protocol,
            host_key.as_deref(),
            &admitted,
        ),
        Role::Guest => registry
            .join_with(&session_id, tx.clone(), resume.as_deref())
            .map(|p| (p, false)),
        // A peer never "resumes": there is no agent whose absence it could
        // be waiting out.
        Role::Peer if owner.is_none() => registry
            .join_peer_checked(&session_id, tx.clone(), None, |_| true)
            .map(|(p, _created)| (p, false)),
        // The pad's owner, on a sign-in read at the upgrade, which may have
        // ended since: asked again under the room's lock, as signing out
        // closes owners under it (`Registry::join_peer_checked`). A database
        // lookup, so off the workers; one that fails lets nobody in as owner.
        Role::Peer => {
            let (registry, accounts) = (registry.clone(), gate.accounts.clone());
            let (name, tx) = (session_id.clone(), tx.clone());
            let (joined, left) = crate::http_accounts::blocking(move || {
                let mut left = None;
                let joined = registry.join_peer_checked(&name, tx, owner, |key| {
                    left = accounts.session_left(key).unwrap_or_else(|e| {
                        warn!(session = %name, error = %e.message(), "could not look up an owner's sign-in; not let in as owner");
                        None
                    });
                    left.is_some()
                });
                (joined, left)
            })
            .await;
            signed_in_for = left;
            joined.map(|(p, _created)| (p, false))
        }
    };

    let (me, resumed): (Participant, bool) = match joined {
        Ok(pair) => pair,
        Err(JoinError::HostTaken) => refuse!("host_taken", "this session already has a host"),
        Err(JoinError::NotTheHost) => {
            warn!(session = %session_id, %caller, "refused: a host claim without the key the session was opened with");
            refuse!(
                "not_the_host",
                "this session belongs to the agent that opened it"
            )
        }
        Err(JoinError::NoSuchSession) => {
            refuse!("no_such_session", "no open session with that id")
        }
        Err(JoinError::Locked) => refuse!("locked", "the host has locked this session"),
        Err(JoinError::WrongShape) => refuse!(
            "wrong_shape",
            "that name belongs to a different kind of session"
        ),
        // Not a door shut for good: the page knocks again, and is let in on
        // what it holds without the sign-in.
        Err(JoinError::SignedOut) => {
            refuse!("signed_out", "the sign-in this page came with has ended")
        }
    };
    // Who may open the pad may have changed since the lookup above — a link
    // reset, the pad deleted, an account taking a name that was nobody's.
    // Whatever changes it then closes who is in the room (`evict_peers`), and
    // missed a socket still on its way in, which stayed what it had been until
    // it dropped (December 2026). Asked again now that the room knows this
    // one: a change from here on finds it there. Not under the room's lock, as
    // an owner's sign-in is asked about: this is everybody who opens a pad,
    // and a room's frames would wait on the accounts database for each. The
    // page knocks again, and is let in as what it is now.
    if me.role == Role::Peer {
        let accounts = gate.accounts.clone();
        let (name, user, code) = (session_id.clone(), gate.user, code);
        let now =
            crate::http_accounts::blocking(move || accounts.access(&name, user, code.as_deref()))
                .await;
        if !now.is_ok_and(|now| Some(now.role) == granted) {
            registry.leave(&session_id, &me, &tx);
            refuse!("changed", "who can open this pad changed");
        }
    }

    info!(session = %session_id, participant = me.id, role = ?me.role, "joined");
    if !gate.counted {
        registry.uncount(&session_id, me.id);
    }
    if me.role != Role::Host {
        beats.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    // Who is here, and everyone here told: under the lock somebody leaving is
    // taken out and said to have left under (`Session::remove`), so that a
    // list with them in it cannot follow the word that they have gone.
    let control = |msg: &Control| {
        Frame::json(Channel::Control, TARGET_ALL, msg)
            .map(|f| Bytes::from(f.encode()))
            .unwrap_or_default()
    };
    registry.with(&session_id, |s| {
        // Put out already, between coming in and here: they have been told.
        if !s.holds(&me, &tx) {
            return;
        }
        send_control(
            &tx,
            &Control::Welcome {
                participant_id: me.id,
                // A session this host has just opened has nobody else in it.
                // A guest quick enough to be in before this line is announced
                // like any other, and an agent that found one listed would
                // take it for a session the relay had kept, numbers and all.
                participants: match me.role {
                    Role::Host if !resumed => vec![me.clone()],
                    _ => s.participants(),
                },
                // What the host speaks, so a guest can tell the difference
                // between a quiet session and one where nothing it sends can
                // be decrypted. Read from the session rather than this
                // connection: for a guest the relevant version is the host's,
                // and for the host it is simply its own coming back.
                host_protocol: s.host_protocol,
            },
        );
        match me.role {
            Role::Guest => {
                // Whether it is locked, which used to be said only as it
                // changed: a guest who reloaded in a locked session had
                // nothing to say so, and one away while it changed went on
                // showing what it had been.
                send_control(&tx, &Control::Locked { locked: s.locked });
                // Arriving while the host is away, a guest heard nothing about
                // it: connected, no files, no terminals, and no reason why — an
                // empty session, as far as they could tell. They are told what
                // everyone already here was told, with the time that is left.
                if let Some(at) = s.host_left_at {
                    let left = HOST_GRACE.saturating_sub(at.elapsed());
                    send_control(
                        &tx,
                        &Control::HostAway {
                            grace_secs: left.as_secs().max(1),
                        },
                    );
                }
                // Membership is a relay-level notice, not guest-to-guest
                // traffic: the routing rules still forbid guests addressing
                // each other, but everyone needs to know who is in the room.
                let joined = control(&Control::Joined {
                    participant: me.clone(),
                });
                s.send_host(&joined);
                s.send_others(me.id, &joined);
            }
            // Everyone already in the room hears about the arrival. Unlike a
            // hosted session there is nobody to tell separately.
            Role::Peer => s.send_others(
                me.id,
                &control(&Control::Joined {
                    participant: me.clone(),
                }),
            ),
            // With the lock, which may have been turned while the host was
            // away, when nobody could be told.
            Role::Host if resumed => {
                info!(session = %session_id, "host resumed inside its grace period");
                s.send_all_guests(&control(&Control::HostBack));
                s.send_all_guests(&control(&Control::Locked { locked: s.locked }));
            }
            Role::Host => {}
        }
    });

    // ---- routing --------------------------------------------------------
    // Ctrl-C on the agent sends `Close`. Anything else that ends the host's
    // socket is a blip, and the session waits for it.
    let mut host_exit = HostExit::Dropped;
    // Set between an accepted offer and the blob that follows it.
    let mut expecting: Option<Expecting> = None;
    // When the sign-in that made this socket the pad's owner runs out. The
    // room then lets it go as signing out would, and the page comes back as
    // whatever it is without it. It kept the owner's place for as long as
    // the socket stayed open, while the same cookie was refused by every
    // request over HTTP (audit B06).
    let mut owner_until = signed_in_for.map(|left| tokio::time::Instant::now() + left);

    // The writer has ended: the last word was said to somebody put out, or
    // they fell too far behind, or the socket is broken.
    let mut silenced = false;
    // Put out by somebody else, rather than gone by itself.
    let mut put_out = false;

    loop {
        let frame = tokio::select! {
            frame = next_frame(&mut stream, &writing, &tx) => frame,
            // Nothing more will be said on this socket, so nothing more is
            // listened for. It was, for as long as a client that never
            // answered the Close kept sending pings — and once its number was
            // somebody else's, it was taken for them (December 2026).
            _ = &mut writer => {
                silenced = true;
                put_out = true;
                break;
            }
            () = until(owner_until) => {
                owner_until = None;
                info!(session = %session_id, participant = me.id, "an owner's sign-in ran out; let go");
                registry.evict_peer(
                    &session_id,
                    me.id,
                    crate::http_accounts::closed("your sign-in has expired"),
                );
                // On until the socket closes, as one signing out closed
                // does: a frame from it now finds it gone from the room.
                continue;
            }
        };
        let Some(frame) = frame else { break };
        if !registry.holds(&session_id, &me, &tx) {
            debug!(
                participant = me.id,
                "frame from a removed participant; closing socket"
            );
            put_out = true;
            break;
        }
        // Two shapes, and the rules differ because the topologies do.
        //
        // Hosted: the host may address one guest or broadcast; a guest may
        // only reach the host. Guests cannot reach each other, which removes
        // a whole class of question about what one guest can do to another.
        //
        // Peer: everyone reaches everyone else, always by broadcast. That is
        // not a relaxation of the rule above but a different room — there is
        // no machine at the centre to protect, and the participants are
        // already editing one shared folder.
        match me.role {
            Role::Guest => {
                // Control messages are relay authority. Guests never need to
                // originate one after the handshake, and forwarding malformed
                // cleartext control to the agent used to terminate the host.
                if frame.channel == Channel::Control {
                    debug!("guest control frame dropped");
                    continue;
                }
                if frame.channel.is_encrypted() && frame.target != me.id {
                    debug!(
                        "guest sent encrypted content without its authenticated sender id; dropped"
                    );
                    continue;
                }
                if !frame.channel.is_encrypted() && frame.target != TARGET_ALL {
                    debug!("guest tried to address a participant directly; dropped");
                    continue;
                }
                // A guest asking for the stored copy is answered by the
                // relay, not forwarded — the host may not be there.
                if frame.channel == Channel::Store {
                    if matches!(frame.parse_json::<Store>(), Ok(Store::Fetch)) {
                        match registry.snapshot(&session_id) {
                            Some((sealed, files)) => {
                                // Header and blob as one unit, or a copy over
                                // the outbox's 8 MB never arrived — see
                                // `Outbox::send_all`.
                                let header = Frame::json(
                                    Channel::Store,
                                    TARGET_ALL,
                                    &Store::Snapshot {
                                        bytes: sealed.len() as u64,
                                        files,
                                    },
                                );
                                if let Ok(header) = header {
                                    let blob = Frame::stream(
                                        Channel::Store,
                                        SNAPSHOT_STREAM,
                                        me.id,
                                        sealed,
                                    );
                                    let _ = tx.send_all(vec![header.encode(), blob.encode()]);
                                }
                            }
                            None => send_json(&tx, Channel::Store, &Store::Empty),
                        }
                    }
                    continue;
                }
                // Encrypted frames already carry the sender in authenticated
                // routing metadata. Rewriting it here would invalidate them.
                //
                // Note what this costs: nothing stamps a guest's *unencrypted*
                // frames any more, so control and store traffic reaches the
                // host with `target` still 0 rather than the sender's id.
                // Nothing reads it there today — every `frame.target` on the
                // host sits on pty, fs, doc or presence — but a handler added
                // later will get 0 and no hint as to why.
                registry.with(&session_id, |s| s.send_host(&Bytes::from(frame.encode())));
            }
            Role::Peer => {
                if frame.channel == Channel::Control {
                    debug!("peer control frame dropped");
                    continue;
                }
                // A viewer watches. It may ask for a document's state and say
                // it has none to give; an edit, a cursor or a nudge to re-read
                // the folder goes nowhere.
                if viewer && !viewer_may_send(&frame) {
                    debug!("viewer frame dropped");
                    continue;
                }
                // Same rule a guest follows — you may only speak as yourself,
                // so the id cannot be forged and, on channels that seal their
                // header, cannot be rewritten by us either. What differs is
                // where it lands: a guest reaches the host, a peer reaches
                // everyone else at once.
                //
                // Peers therefore broadcast and never address one another
                // directly. Bringing a newcomer up to date is a broadcast
                // too, which is how the CRDT layer does it anyway.
                if frame.target != me.id {
                    debug!("peer frame not stamped with its own id; dropped");
                    continue;
                }
                let bytes = Bytes::from(frame.encode());
                registry.with(&session_id, |s| s.send_others(me.id, &bytes));
            }
            Role::Host if frame.channel == Channel::Store => {
                if frame.stream_id == SNAPSHOT_STREAM {
                    // The blob for the offer we just accepted. Anything not
                    // announced is dropped rather than trusted.
                    match expecting.take() {
                        // A piece of it, from an agent that offered pieces:
                        // kept, and said to have arrived, which is what the
                        // agent waits for before sending far past it.
                        Some(mut some) if some.parts => {
                            some.got.extend_from_slice(&frame.payload);
                            let received = some.got.len() as u64;
                            if received > some.bytes {
                                warn!(
                                    session = %session_id,
                                    advertised = some.bytes,
                                    actual = received,
                                    "snapshot pieces ran past their accepted offer; dropped"
                                );
                            } else {
                                send_json(&tx, Channel::Store, &Store::Got { received });
                                if received == some.bytes {
                                    registry.put_snapshot(&session_id, some.got, some.files);
                                } else {
                                    expecting = Some(some);
                                }
                            }
                        }
                        Some(Expecting { bytes, files, .. })
                            if bytes <= MAX_SNAPSHOT_BYTES
                                && frame.payload.len() as u64 == bytes =>
                        {
                            registry.put_snapshot(&session_id, frame.payload, files)
                        }
                        Some(Expecting { bytes, .. }) => warn!(
                            session = %session_id,
                            advertised = bytes,
                            actual = frame.payload.len(),
                            "snapshot blob did not match its accepted offer; dropped"
                        ),
                        None => debug!("unannounced snapshot blob; dropped"),
                    }
                    continue;
                }
                match frame.parse_json::<Store>() {
                    Ok(Store::Offer {
                        bytes,
                        files,
                        parts,
                    }) => {
                        match registry.offer_snapshot(&session_id, bytes, files) {
                            Ok(()) => {
                                // A new offer is a new blob: whatever of the
                                // last had arrived is forgotten.
                                expecting = Some(Expecting {
                                    bytes,
                                    files,
                                    parts,
                                    got: Vec::new(),
                                });
                                send_json(&tx, Channel::Store, &Store::Accepted { parts });
                            }
                            Err(reason) => {
                                expecting = None;
                                send_json(&tx, Channel::Store, &Store::Rejected { reason });
                            }
                        }
                    }
                    // Sync switched off: forget what we were holding, and what
                    // had arrived of the next, whose last pieces may still be
                    // on their way and made it a copy all the same.
                    Ok(Store::Empty) => {
                        expecting = None;
                        registry.clear_snapshot(&session_id);
                    }
                    _ => {}
                }
                continue;
            }
            Role::Host => {
                if let Channel::Control = frame.channel {
                    match frame.parse_json::<Control>() {
                        Ok(Control::Kick { participant_id }) => {
                            kick(&registry, &session_id, participant_id);
                            continue;
                        }
                        Ok(Control::Close) => {
                            host_exit = HostExit::Deliberate;
                            break;
                        }
                        Ok(Control::Lock { locked }) => {
                            registry.set_locked(&session_id, locked);
                            info!(session = %session_id, locked, "lock changed");
                            if let Ok(f) = Frame::json(
                                Channel::Control,
                                TARGET_ALL,
                                &Control::Locked { locked },
                            ) {
                                let bytes = Bytes::from(f.encode());
                                registry.with(&session_id, |s| s.send_all_guests(&bytes));
                            }
                            continue;
                        }
                        _ => {}
                    }
                }
                let bytes = Bytes::from(frame.encode());
                registry.with(&session_id, |s| {
                    if frame.target == TARGET_ALL {
                        s.send_all_guests(&bytes);
                    } else {
                        s.send_one(frame.target, &bytes);
                    }
                });
            }
        }
    }

    // ---- teardown -------------------------------------------------------
    match me.role {
        Role::Host => {
            let notice = match host_exit {
                HostExit::Deliberate => Control::Closed {
                    reason: "the host closed this session".into(),
                },
                HostExit::Dropped => Control::HostAway {
                    grace_secs: HOST_GRACE.as_secs(),
                },
            };
            let bytes = Frame::json(Channel::Control, TARGET_ALL, &notice)
                .map(|f| f.encode())
                .unwrap_or_default();
            let theirs = registry.host_gone_from(&session_id, host_exit, &bytes, &tx);
            match host_exit {
                _ if !theirs => debug!(session = %session_id, "a host's old socket ended"),
                HostExit::Deliberate => info!(session = %session_id, "session closed"),
                HostExit::Dropped => {
                    info!(session = %session_id, grace = ?HOST_GRACE, "host away, holding")
                }
            }
        }
        Role::Guest | Role::Peer => registry.leave(&session_id, &me, &tx),
    }

    // Somebody put out hears the rest of what was going to them, the reason
    // last, and has a moment to answer the Close. Ended here, a socket their
    // client was still sending on is reset, and the reason lost with it:
    // their page took being removed for a blip, and knocked again.
    if put_out {
        drop(tx);
        let _ = tokio::time::timeout(LAST_WORD, async {
            let answered = async {
                while let Some(Ok(msg)) = stream.next().await {
                    if matches!(msg, Message::Close(_)) {
                        break;
                    }
                }
            };
            if silenced {
                answered.await;
            } else {
                let _ = tokio::join!(&mut writer, answered);
            }
        })
        .await;
    }
    writer.abort();
}

fn kick(registry: &Registry, session_id: &str, participant_id: u32) {
    registry.kick_guest(
        session_id,
        participant_id,
        crate::http_accounts::closed("removed by the host"),
    );
    warn!(session = %session_id, participant_id, "kicked");
}

/// Until `at`, or for ever when there is no `at`.
async fn until(at: Option<tokio::time::Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

/// What a socket sent first.
enum First {
    Frame(Frame),
    /// Bigger than [`MAX_HELLO_BYTES`]: this many bytes.
    TooBig(usize),
    Gone,
}

/// The socket's first frame, refused by its length before anything reads
/// it: neither decoded nor parsed. Whatever else arrives first is skipped,
/// as [`next_frame`] skips it.
async fn first_frame(stream: &mut futures_util::stream::SplitStream<WebSocket>) -> First {
    loop {
        match stream.next().await {
            Some(Ok(Message::Binary(b))) if b.len() > MAX_HELLO_BYTES => {
                return First::TooBig(b.len())
            }
            Some(Ok(Message::Binary(b))) => match Frame::decode(&b) {
                Ok(f) => return First::Frame(f),
                Err(e) => debug!("bad frame: {e}"),
            },
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return First::Gone,
            Some(Ok(_)) => {}
        }
    }
}

async fn next_frame(
    stream: &mut futures_util::stream::SplitStream<WebSocket>,
    writing: &parking_lot::Mutex<Writing>,
    tx: &Outbox,
) -> Option<Frame> {
    let mut heard = tokio::time::Instant::now();
    // Nothing is waited for on behalf of a socket that has fallen too far
    // behind already: it ends as soon as the write under way does.
    let gone_at = |heard| {
        if tx.closed() {
            heard + SILENT_FOR
        } else {
            writing.lock().gone_at(heard)
        }
    };
    loop {
        let msg = match tokio::time::timeout_at(gone_at(heard), stream.next()).await {
            Ok(Some(Ok(msg))) => msg,
            Ok(_) => return None,
            // A large frame begun since then.
            Err(_) if gone_at(heard) > tokio::time::Instant::now() => continue,
            // Pinged three times and not a word, pongs included: gone. For a
            // host, its guests are told it is away — rather than waiting on
            // it, connected as far as anyone could see, for ever.
            Err(_) => {
                debug!("socket silent for {SILENT_FOR:?}; treating it as gone");
                return None;
            }
        };
        heard = tokio::time::Instant::now();
        match msg {
            Message::Binary(b) => match Frame::decode(&b) {
                Ok(f) => return Some(f),
                Err(e) => {
                    debug!("bad frame: {e}");
                    continue;
                }
            },
            Message::Close(_) => return None,
            _ => continue,
        }
    }
}

fn send_control(tx: &Outbox, msg: &Control) {
    if let Ok(f) = Frame::json(Channel::Control, TARGET_ALL, msg) {
        let _ = tx.send(f.encode());
    }
}

fn send_json<T: serde::Serialize>(tx: &Outbox, channel: Channel, msg: &T) {
    if let Ok(f) = Frame::json(channel, TARGET_ALL, msg) {
        let _ = tx.send(f.encode());
    }
}

/// The copy of its folder a host has offered and been told to send: how much
/// was announced, and — from an agent that sends it in pieces — what has
/// arrived of it so far.
struct Expecting {
    bytes: u64,
    files: u32,
    parts: bool,
    got: Vec<u8>,
}

fn send_error(tx: &Outbox, code: &str, message: &str) {
    send_control(
        tx,
        &Control::Error {
            code: code.into(),
            message: message.into(),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_large_frame_on_a_slow_line_is_not_silence() {
        let heard = tokio::time::Instant::now();
        let after = |writing: &Writing| writing.gone_at(heard) - heard;
        assert_eq!(after(&Writing::default()), SILENT_FOR);

        // The whole copy of a folder, being taken at the slowest a socket may
        // take it: not a pong until it has all gone, and not gone before.
        let copy = crate::session::MAX_SNAPSHOT_BYTES;
        let taking = Writing {
            now: Some((heard + Duration::from_secs(10), copy as usize)),
            finished: None,
        };
        assert!(after(&taking) >= Duration::from_secs(10 + copy / SLOWEST));
        // Bounded all the same: a reader that has stopped goes in the end.
        assert!(after(&taking) <= Duration::from_secs(10 * 60));

        // A terminal's output is let go when it always was.
        let stuck = Writing {
            now: Some((heard, 64 * 1024)),
            finished: None,
        };
        assert!(after(&stuck) <= SILENT_FOR + Duration::from_secs(1));

        // Taken at last: from here on there is a ping to answer.
        let done = heard + Duration::from_secs(300);
        let taken = Writing {
            now: None,
            finished: Some(done),
        };
        assert_eq!(taken.gone_at(heard), done + SILENT_FOR);
    }
}
