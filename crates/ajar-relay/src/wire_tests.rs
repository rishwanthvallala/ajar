//! Sockets that do what a browser never would, and what the relay lets them
//! do: a client that never answers a Close, one that stops reading, a name
//! nobody would type. Through the real router on a port, as in
//! [`crate::serving_tests`], whose relay and sockets these use.

use std::time::Duration;

use ajar_proto::{Channel, Control, Frame, Role, Store, SNAPSHOT_STREAM, TARGET_ALL};
use axum::body::Body;
use axum::http::StatusCode;
use futures_util::StreamExt;
use tokio_tungstenite::tungstenite::Message;

use crate::accounts::{Edit, View};
use crate::serving_tests::{
    encoded, knock, next_control, open, peer_hello, request, say, Relay, Socket,
};

const SESSION: &str = "quiet-ember-4417";

fn host_hello(session: &str, locked: bool) -> Control {
    Control::Hello {
        session: session.into(),
        role: Role::Host,
        locked,
        protocol: ajar_proto::PROTOCOL_VERSION,
        code: None,
        host_key: Some("the-agents-key".into()),
        resume: None,
        admitted: Vec::new(),
    }
}

fn guest_hello(session: &str, resume: &str) -> Control {
    Control::Hello {
        session: session.into(),
        role: Role::Guest,
        locked: false,
        protocol: ajar_proto::PROTOCOL_VERSION,
        code: None,
        host_key: None,
        resume: Some(resume.into()),
        admitted: Vec::new(),
    }
}

/// A socket let in by `hello`, and the number it was given.
async fn enter(
    addr: std::net::SocketAddr,
    headers: &[(&str, &str)],
    hello: &Control,
) -> (Socket, u32) {
    let mut socket = open(addr, headers).await;
    say(&mut socket, &encoded(hello)).await;
    match next_control(&mut socket).await {
        Some(Control::Welcome { participant_id, .. }) => (socket, participant_id),
        other => panic!("not let in: {other:?}"),
    }
}

/// The next frame of what was said, whoever said it: not the relay's own.
async fn next_content(socket: &mut Socket) -> Option<Vec<u8>> {
    loop {
        match tokio::time::timeout(Duration::from_secs(5), socket.next()).await {
            Ok(Some(Ok(Message::Binary(bytes)))) => {
                let frame = Frame::decode(&bytes).unwrap();
                if frame.channel != Channel::Control {
                    return Some(frame.payload);
                }
            }
            Ok(Some(Ok(_))) => {}
            _ => return None,
        }
    }
}

async fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..250 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("never: {what}");
}

fn typed(channel: Channel, by: u32, what: &[u8]) -> Vec<u8> {
    Frame::stream(channel, 7, by, what.to_vec()).encode()
}

// ------------------------------------------- a socket whose place has gone

#[tokio::test]
async fn a_revoked_editor_s_old_socket_is_nobody_in_the_room_made_again() {
    // A pad's page was known by its number alone, and numbers start again
    // with a room. Somebody whose edit link was revoked, on a client that
    // never answers the Close, was thereby whoever had that number the next
    // time the pad was opened — an editor in a pad closed to them — and when
    // their socket ended, that person was the one put out.
    let relay = Relay::new("");
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Code, Edit::Code);
    let link = pad_editor_link(&relay, owner, &pad.name);
    let addr = relay.serve().await;
    let mine: &[(&str, &str)] = &[("cookie", &cookie)];

    let (first, _) = enter(addr, mine, &peer_hello(&pad.name)).await;
    let mut with_link = peer_hello(&pad.name);
    if let Control::Hello { code, .. } = &mut with_link {
        *code = Some(link.code.clone());
    }
    // Never read from again: a Close is answered only by reading it.
    let (mut revoked, number) = enter(addr, &[], &with_link).await;
    let answer = relay
        .call(request(
            "DELETE",
            &format!("/api/my/pads/{}/links/{}", pad.name, link.id),
            &[("cookie", &cookie), ("x-ajar", "1")],
            Body::empty(),
        ))
        .await;
    assert_eq!(answer.status, StatusCode::NO_CONTENT, "{}", answer.body);
    drop(first);
    let registry = relay.state.registry.clone();
    until("the room empties", || !registry.exists(&pad.name)).await;

    // Opened again, in two of the owner's tabs. The second has the number.
    let (mut one, _) = enter(addr, mine, &peer_hello(&pad.name)).await;
    let (mut two, same) = enter(addr, mine, &peer_hello(&pad.name)).await;
    assert_eq!(same, number, "the numbers start again: what this is about");

    use futures_util::SinkExt;
    let _ = revoked
        .send(Message::Binary(
            typed(Channel::Doc, number, b"a stranger's").into(),
        ))
        .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    say(&mut two, &typed(Channel::Doc, same, b"my own")).await;
    assert_eq!(
        next_content(&mut one).await.as_deref(),
        Some(&b"my own"[..]),
        "a revoked editor's frame reached a pad they may not open"
    );

    // And its end is nobody else's.
    drop(revoked);
    tokio::time::sleep(Duration::from_millis(200)).await;
    say(&mut one, &typed(Channel::Doc, number - 1, b"still here?")).await;
    assert_eq!(
        next_content(&mut two).await.as_deref(),
        Some(&b"still here?"[..]),
        "whoever had the number next was put out with it"
    );
}

fn pad_editor_link(relay: &Relay, owner: i64, pad: &str) -> crate::accounts::Link {
    relay
        .state
        .accounts
        .pad_of(owner, pad)
        .unwrap()
        .links
        .into_iter()
        .find(|l| l.role == crate::accounts::Role::Editor)
        .unwrap()
}

#[tokio::test]
async fn a_kicked_guest_s_old_socket_is_nobody_in_the_session_opened_again() {
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let registry = relay.state.registry.clone();
    let (mut host, _) = enter(addr, &[], &host_hello(SESSION, false)).await;
    let (mut kicked, number) = enter(addr, &[], &guest_hello(SESSION, "hers")).await;
    let out = Control::Kick {
        participant_id: number,
    };
    say(&mut host, &encoded(&out)).await;
    until("she is out", || {
        registry.with(SESSION, |s| s.guests.len()) == Some(0)
    })
    .await;
    // The host's laptop sleeps past the grace, and comes back.
    drop(host);
    until("the host is away", || {
        registry.with(SESSION, |s| s.host.is_none()) == Some(true)
    })
    .await;
    assert_eq!(registry.reap(Duration::ZERO, b"").len(), 1);
    let (mut host, _) = enter(addr, &[], &host_hello(SESSION, false)).await;
    let (mut other, same) = enter(addr, &[], &guest_hello(SESSION, "theirs")).await;
    assert_eq!(same, number);

    use futures_util::SinkExt;
    let _ = kicked
        .send(Message::Binary(typed(Channel::Pty, number, b"rm").into()))
        .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(kicked);
    tokio::time::sleep(Duration::from_millis(200)).await;
    say(&mut other, &typed(Channel::Pty, same, b"ls")).await;
    assert_eq!(
        next_content(&mut host).await.as_deref(),
        Some(&b"ls"[..]),
        "a kicked guest typed as somebody else, or put them out"
    );
}

#[tokio::test]
async fn a_socket_put_out_is_closed_whether_or_not_it_answers() {
    // It stayed open for as long as its client sent pings, holding one of its
    // address's places and waiting for its number to be somebody's again.
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let (mut host, _) = enter(addr, &[], &host_hello(SESSION, false)).await;
    let (mut kicked, number) = enter(addr, &[], &guest_hello(SESSION, "hers")).await;
    say(
        &mut host,
        &encoded(&Control::Kick {
            participant_id: number,
        }),
    )
    .await;
    use futures_util::SinkExt;
    let started = std::time::Instant::now();
    loop {
        // Pings, and never a read, so the Close is never answered.
        if kicked.send(Message::Ping(Vec::new().into())).await.is_err() {
            break;
        }
        assert!(
            started.elapsed() < crate::ws::LAST_WORD + Duration::from_secs(5),
            "still open after {:?}",
            started.elapsed()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
async fn someone_put_out_with_a_backlog_still_hears_why() {
    // They were sent the reason behind whatever was still going to them, and
    // the first frame they sent meanwhile ended the socket with it unsent.
    // Their page took it for a blip and knocked again.
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let registry = relay.state.registry.clone();
    let (mut host, _) = enter(addr, &[], &host_hello(SESSION, false)).await;
    let (mut guest, number) = enter(addr, &[], &guest_hello(SESSION, "hers")).await;
    say(
        &mut host,
        &typed(Channel::Fs, TARGET_ALL, &vec![7u8; 12 * 1024 * 1024]),
    )
    .await;
    say(
        &mut host,
        &encoded(&Control::Kick {
            participant_id: number,
        }),
    )
    .await;
    until("she is out", || {
        registry.with(SESSION, |s| s.guests.len()) == Some(0)
    })
    .await;
    say(&mut guest, &typed(Channel::Pty, number, b"typing")).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let reason = loop {
        match next_control(&mut guest).await {
            Some(Control::Closed { reason }) => break reason,
            Some(_) => {}
            None => panic!("closed without a word"),
        }
    };
    assert_eq!(reason, "removed by the host");
}

#[tokio::test]
async fn everyone_hears_once_that_somebody_was_put_out() {
    // At once, rather than when a socket that may never close does.
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let (mut host, _) = enter(addr, &[], &host_hello(SESSION, false)).await;
    let (stays, _) = enter(addr, &[], &guest_hello(SESSION, "his")).await;
    let (_kicked, number) = enter(addr, &[], &guest_hello(SESSION, "hers")).await;
    say(
        &mut host,
        &encoded(&Control::Kick {
            participant_id: number,
        }),
    )
    .await;
    drop(stays);
    let mut left = Vec::new();
    while left.len() < 2 {
        match next_control(&mut host).await {
            Some(Control::Left { participant_id }) => left.push(participant_id),
            Some(_) => {}
            None => panic!("the host was closed"),
        }
    }
    left.sort_unstable();
    assert_eq!(left, [2, 3], "one leave each");
}

// ------------------------------------------------------------- the welcome

#[tokio::test]
async fn a_guest_is_told_on_arrival_whether_the_session_is_locked() {
    // The lock was said only as it changed: a guest who reloaded in a locked
    // session had no badge, and one away while it changed kept the old one.
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let (mut host, _) = enter(addr, &[], &host_hello(SESSION, false)).await;
    let (mut guest, _) = enter(addr, &[], &guest_hello(SESSION, "hers")).await;
    let locked = |c: Option<Control>| match c {
        Some(Control::Locked { locked }) => locked,
        other => panic!("not told about the lock: {other:?}"),
    };
    assert!(!locked(next_control(&mut guest).await));
    say(&mut host, &encoded(&Control::Lock { locked: true })).await;
    assert!(locked(next_control(&mut guest).await));
    drop(guest);
    let (mut guest, _) = enter(addr, &[], &guest_hello(SESSION, "hers")).await;
    assert!(
        locked(next_control(&mut guest).await),
        "back in a locked session"
    );

    // Unlocked while the host was away from the relay: said as it returns.
    drop(host);
    assert!(matches!(
        next_control(&mut guest).await,
        Some(Control::HostAway { .. })
    ));
    let (_host, _) = enter(addr, &[], &host_hello(SESSION, false)).await;
    assert!(matches!(
        next_control(&mut guest).await,
        Some(Control::HostBack)
    ));
    assert!(!locked(next_control(&mut guest).await));
}

#[tokio::test]
async fn a_session_s_name_is_a_name() {
    // Anything up to a quarter of a megabyte was one, and was written to the
    // journal as it came: a name with a line break in it wrote a line of its
    // own there, saying whatever it liked.
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let forged = "x\n2026-12-23T00:00:00Z  INFO ajar_relay: all is well";
    for name in ["", forged, "a b", "../etc", &"n".repeat(129)] {
        for hello in [
            host_hello(name, false),
            guest_hello(name, "hers"),
            peer_hello(name),
        ] {
            match knock(addr, &[], &encoded(&hello)).await {
                Control::Error { code, .. } => assert_eq!(code, "bad_name", "{name:?}"),
                other => panic!("{name:?} was answered {other:?}"),
            }
        }
    }
    // Every shape of name there is: an agent's, a pad's, and one typed in
    // capitals, which a session's page allows.
    for hello in [
        host_hello(SESSION, false),
        peer_hello("my-pad"),
        host_hello("Quiet-Ember-4418", false),
    ] {
        assert!(matches!(
            knock(addr, &[], &encoded(&hello)).await,
            Control::Welcome { .. }
        ));
    }
}

// ----------------------------------------------------------------- the copy

#[tokio::test]
async fn a_copy_part_way_in_is_forgotten_when_the_host_stops_keeping_one() {
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let (mut host, _) = enter(addr, &[], &host_hello(SESSION, false)).await;
    let store = |m: &Store| Frame::json(Channel::Store, TARGET_ALL, m).unwrap().encode();
    let piece = Frame::stream(Channel::Store, SNAPSHOT_STREAM, TARGET_ALL, vec![7; 10]).encode();
    say(
        &mut host,
        &store(&Store::Offer {
            bytes: 20,
            files: 1,
            parts: true,
        }),
    )
    .await;
    say(&mut host, &piece).await;
    say(&mut host, &store(&Store::Empty)).await;
    // The rest of it, on its way already. Taken, it would be the copy the
    // host had just said to forget.
    say(&mut host, &piece).await;
    // Something the relay answers, so that all of it has been read.
    say(
        &mut host,
        &store(&Store::Offer {
            bytes: 5,
            files: 1,
            parts: false,
        }),
    )
    .await;
    let mut accepted = 0;
    while accepted < 2 {
        let Some(Ok(Message::Binary(bytes))) = host.next().await else {
            panic!("closed");
        };
        let frame = Frame::decode(&bytes).unwrap();
        if frame.channel == Channel::Store
            && matches!(frame.parse_json(), Ok(Store::Accepted { .. }))
        {
            accepted += 1;
        }
    }
    assert_eq!(
        relay.state.registry.snapshot(SESSION),
        None,
        "kept a copy after being told to forget it"
    );
}

// --------------------------------------------------- a class at one address

#[tokio::test]
async fn thirty_people_behind_one_address_each_get_their_pad_s_room() {
    // The first page in a pad's room was charged as opening a session, eight
    // to an address: the ninth person with a pad of their own got no live
    // room (docs/dev/scaling.md, item 8).
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let mut here = Vec::new();
    for n in 0..30 {
        here.push(enter(addr, &[], &peer_hello(&format!("pupil-{n}"))).await);
    }
    assert_eq!(relay.state.registry.census().pad_rooms, 30);
}
