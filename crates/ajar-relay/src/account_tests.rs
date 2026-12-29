//! Accounts and paying over the wire, where what matters is what happens at
//! the same moment: a save and the pad's deletion, a socket and the link it
//! came by, thirty presses of Pay. Beside `serving_tests.rs`, whose relay and
//! requests these use.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use ajar_proto::{Control, Role};
use axum::body::Body;
use axum::extract::State;
use axum::http::{header, Request, StatusCode};
use axum::routing::{get as on_get, post as on_post};
use serde_json::json;

use crate::accounts::{Edit, Role as AccountRole, View};
use crate::serving_tests::*;

const ORIGIN: &str = "https://pad.example";

/// The headers a page of ours sends with a change, signed in as `cookie`.
fn from_our_page(cookie: &str) -> [(&str, &str); 4] {
    [
        ("cookie", cookie),
        ("origin", ORIGIN),
        ("x-ajar", "1"),
        ("content-type", "application/json"),
    ]
}

/// A request sent now, its answer to be had later.
fn sent(relay: &Arc<Relay>, request: Request<Body>) -> tokio::task::JoinHandle<Answer> {
    let relay = relay.clone();
    tokio::spawn(async move { relay.call(request).await })
}

/// Long enough for a request that waits for nobody to have finished.
async fn a_moment() {
    tokio::time::sleep(Duration::from_millis(150)).await;
}

/// Wait for something that is about to be so; false if it never is. Twelve
/// seconds, since a busy Mac can take ten to let one of its own programs
/// connect to another.
async fn soon(is_so: impl Fn() -> bool) -> bool {
    for _ in 0..240 {
        if is_so() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

fn a_file(content: &str) -> serde_json::Value {
    json!([{ "path": "notes.txt", "content": content }])
}

/// A server on a port of its own, playing somebody else's.
async fn stand_in(app: axum::Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

// ------------------------------------------- saves, and who may still save

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_save_waiting_its_turn_is_refused_once_its_pad_is_deleted_or_locked() {
    // Who may write was asked before the account's write turn and never
    // again: a save that waited while the pad was deleted went in after it,
    // and its files stayed in the store under a name nobody can open.
    let relay = Arc::new(Relay::new(ORIGIN));
    let (owner, cookie) = relay.signed_in("1");
    let deleted = relay.owned_pad(owner, View::Link, Edit::Code);
    let locked = relay.owned_pad(owner, View::Link, Edit::Code);
    let code = |pad: &crate::accounts::PadInfo| {
        let edit = pad.links.iter().find(|l| l.role == AccountRole::Editor);
        edit.unwrap().code.clone()
    };
    let (by_link, by_other) = (code(&deleted), code(&locked));

    let turn = crate::http_accounts::write_turn(&relay.state, owner).await;
    let mine = [("cookie", cookie.as_str()), ("origin", ORIGIN)];
    let saves = [
        sent(&relay, write(&deleted.name, &mine, a_file("mine"))),
        sent(
            &relay,
            write(&deleted.name, &[("x-pad-code", &by_link)], a_file("theirs")),
        ),
        sent(
            &relay,
            write(&locked.name, &[("x-pad-code", &by_other)], a_file("theirs")),
        ),
    ];
    a_moment().await;
    assert!(
        saves.iter().all(|s| !s.is_finished()),
        "all wait their turn"
    );
    relay
        .state
        .accounts
        .delete_pad(owner, &deleted.name)
        .unwrap();
    relay.state.pads.remove(&deleted.name).unwrap();
    relay
        .state
        .accounts
        .change_access(owner, &locked.name, None, Some(Edit::Owner))
        .unwrap();
    drop(turn);

    let mut answers = Vec::new();
    for save in saves {
        answers.push(save.await.unwrap().status);
    }
    assert_eq!(
        answers,
        [StatusCode::GONE, StatusCode::GONE, StatusCode::FORBIDDEN]
    );
    assert!(
        relay.state.pads.get(&deleted.name).unwrap().is_none(),
        "a save landed in a pad already deleted"
    );
    let kept = relay.state.pads.get(&locked.name).unwrap().unwrap();
    assert!(!kept.files.contains_key("notes.txt"), "or in a locked one");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn whatever_ends_somebody_s_saving_is_done_once_no_save_can_follow_it() {
    // The other half: a save asks who may and then takes a moment to be in
    // the store. What is done meanwhile holds at once, for the saves waiting
    // behind that one, and is answered when it is in.
    let relay = Arc::new(Relay::new(ORIGIN));
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Link, Edit::Code);
    let mut edit = pad
        .links
        .into_iter()
        .find(|l| l.role == AccountRole::Editor)
        .unwrap();
    let at = format!("/api/my/pads/{}", pad.name);
    let ask = |method: &str, path: String, body: &str| {
        request(
            method,
            &path,
            &from_our_page(&cookie),
            Body::from(body.to_string()),
        )
    };
    for what in ["lock", "reset", "revoke", "delete"] {
        let change = match what {
            "lock" => ask("PATCH", at.clone(), r#"{"edit":"owner"}"#),
            "reset" => ask(
                "POST",
                format!("{at}/links"),
                r#"{"role":"editor","replace":true}"#,
            ),
            "revoke" => ask("DELETE", format!("{at}/links/{}", edit.id), ""),
            _ => ask("DELETE", at.clone(), ""),
        };
        let being_written = crate::http_accounts::write_turn(&relay.state, owner).await;
        let changing = sent(&relay, change);
        let by_link = || {
            let accounts = &relay.state.accounts;
            accounts.access(&pad.name, None, Some(&edit.code)).unwrap()
        };
        let ended = soon(|| by_link().role < AccountRole::Editor).await;
        assert!(ended, "{what} waited to be done: {:?}", by_link());
        a_moment().await;
        assert!(!changing.is_finished(), "{what} did not wait for a save");
        drop(being_written);
        let answer = changing.await.unwrap();
        assert!(answer.status.is_success(), "{what}: {}", answer.body);
        // And editing by a link again, for the next of them.
        if what != "delete" {
            let accounts = &relay.state.accounts;
            accounts
                .change_access(owner, &pad.name, None, Some(Edit::Code))
                .unwrap();
            edit = accounts
                .new_link(owner, &pad.name, AccountRole::Editor)
                .unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pad_s_files_go_though_whoever_deleted_it_has_gone() {
    // Delete, and the tab closed: the request is dropped where it was, which
    // was waiting for a save to finish.
    let relay = Arc::new(Relay::new(ORIGIN));
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Link, Edit::Code);
    let being_written = crate::http_accounts::write_turn(&relay.state, owner).await;
    let path = format!("/api/my/pads/{}", pad.name);
    let gone = request("DELETE", &path, &from_our_page(&cookie), Body::empty());
    let asked = sent(&relay, gone);
    let deleted = || relay.state.accounts.pad_of(owner, &pad.name).is_err();
    assert!(soon(deleted).await);
    a_moment().await;
    asked.abort();
    assert!(asked.await.is_err());
    drop(being_written);
    let files_gone = || relay.state.pads.get(&pad.name).unwrap().is_none();
    assert!(soon(files_gone).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_account_s_saves_waiting_their_turn_hold_up_nobody_else_s() {
    // A save took its write permit and then waited for its account's turn: as
    // many saves to one account's pads as there are permits held them all.
    let relay = Arc::new(Relay::new(ORIGIN));
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Link, Edit::Code);
    let mine = [("cookie", cookie.as_str()), ("origin", ORIGIN)];
    let turn = crate::http_accounts::write_turn(&relay.state, owner).await;
    let waiting: Vec<_> = (0..crate::WRITE_PERMITS + 4)
        .map(|n| sent(&relay, write(&pad.name, &mine, a_file(&n.to_string()))))
        .collect();
    a_moment().await;

    let other = write("somebody-elses-notes", &[], a_file("hello"));
    let answer = tokio::time::timeout(Duration::from_secs(5), relay.call(other))
        .await
        .expect("a save to another pad waited behind one account's");
    assert_eq!(answer.status, StatusCode::OK, "{}", answer.body);
    drop(turn);
    for one in waiting {
        assert_eq!(one.await.unwrap().status, StatusCode::OK);
    }
}

// ---------------------------------------------- taking a name of one's own

fn take(cookie: &str, name: &str) -> Request<Body> {
    request(
        "POST",
        "/api/my/pads",
        &from_our_page(cookie),
        Body::from(json!({ "name": name }).to_string()),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_name_somebody_is_saving_to_is_not_taken_from_under_them() {
    // The save was let in while the pad was nobody's, and landed in the
    // account's pad: somebody else's files, given to whoever took the name.
    let relay = Arc::new(Relay::new(ORIGIN));
    let (_, cookie) = relay.signed_in("1");
    // A save on its way: let in, and not in the store yet.
    let saving = relay.state.claims.clone().read_owned().await;
    let taking = sent(&relay, take(&cookie, "our-notes"));
    a_moment().await;
    assert!(!taking.is_finished(), "the name was taken past a save");
    relay
        .state
        .pads
        .write("our-notes", &[put("notes.txt", "everybody's")])
        .unwrap();
    drop(saving);
    let answer = taking.await.unwrap();
    assert_eq!(answer.status, StatusCode::CONFLICT, "{}", answer.body);

    // And a save that comes while a name is being taken waits for it, and
    // then asks: the pad is somebody's, who has not let everyone edit it.
    let taking = relay.state.claims.clone().write_owned().await;
    let late = sent(&relay, write("their-notes", &[], a_file("late")));
    a_moment().await;
    assert!(!late.is_finished(), "a save went in while a name was taken");
    let (other, _) = relay.signed_in("2");
    relay
        .state
        .accounts
        .create_pad(other, &|_| false, Some("their-notes"))
        .unwrap();
    drop(taking);
    assert_eq!(late.await.unwrap().status, StatusCode::FORBIDDEN);
    assert!(relay.state.pads.get("their-notes").unwrap().is_none());

    // A pad under three minted words waits for nobody.
    let _saving = relay.state.claims.clone().read_owned().await;
    let minted = request(
        "POST",
        "/api/my/pads",
        &from_our_page(&cookie),
        Body::from("{}"),
    );
    let minted = tokio::time::timeout(Duration::from_secs(5), relay.call(minted));
    assert_eq!(minted.await.unwrap().status, StatusCode::CREATED);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn whoever_was_at_an_address_comes_in_again_once_an_account_takes_it() {
    // They came in as an editor, the address being nobody's, and stayed one
    // in the account's pad: everything typed there, heard and changed.
    let relay = Relay::new(ORIGIN);
    let (_, cookie) = relay.signed_in("1");
    let addr = relay.serve().await;
    let mut waiting = open(addr, &[]).await;
    say(&mut waiting, &encoded(&peer_hello("our-notes"))).await;
    let welcome = next_control(&mut waiting).await;
    assert!(
        matches!(welcome, Some(Control::Welcome { .. })),
        "{welcome:?}"
    );

    let made = relay.call(take(&cookie, "our-notes")).await;
    assert_eq!(made.status, StatusCode::CREATED, "{}", made.body);
    let told = next_control(&mut waiting).await;
    assert!(matches!(told, Some(Control::Closed { .. })), "{told:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_name_an_agent_s_session_is_open_under_is_taken() {
    // The pad was made, and its room refused its own people for as long as
    // the session was open.
    let relay = Relay::new(ORIGIN);
    let (_, cookie) = relay.signed_in("1");
    let addr = relay.serve().await;
    let mut hello = peer_hello("our-notes");
    if let Control::Hello { role, .. } = &mut hello {
        *role = Role::Host;
    }
    let mut host = open(addr, &[]).await;
    say(&mut host, &encoded(&hello)).await;
    let welcome = next_control(&mut host).await;
    assert!(
        matches!(welcome, Some(Control::Welcome { .. })),
        "{welcome:?}"
    );

    let mine = [("cookie", cookie.as_str()), ("origin", ORIGIN)];
    let asked = relay.call(get("/api/my/names/our-notes", &mine)).await;
    assert_eq!(asked.json()["free"], false, "{}", asked.body);
    let made = relay.call(take(&cookie, "our-notes")).await;
    assert_eq!(made.status, StatusCode::CONFLICT, "{}", made.body);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_link_revoked_on_somebody_s_way_in_leaves_them_out() {
    // Revoking closed everybody in the room, and missed whoever had been let
    // in by the link and was not in the room yet: an editor, on a link that
    // no longer worked, until their socket dropped.
    let relay = Relay::new(ORIGIN);
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Owner, Edit::Code);
    let link = relay
        .state
        .accounts
        .new_link(owner, &pad.name, AccountRole::Editor)
        .unwrap();
    let addr = relay.serve().await;
    let mut mine = open(addr, &[("cookie", &cookie), ("origin", ORIGIN)]).await;
    say(&mut mine, &encoded(&peer_hello(&pad.name))).await;
    let welcome = next_control(&mut mine).await;
    assert!(
        matches!(welcome, Some(Control::Welcome { .. })),
        "{welcome:?}"
    );

    // The room held, so that who comes to it is let in and then waits.
    let (tell, held) = std::sync::mpsc::channel();
    let (go, wait) = std::sync::mpsc::channel::<()>();
    let (registry, name) = (relay.state.registry.clone(), pad.name.clone());
    let room = std::thread::spawn(move || {
        registry.with(&name, |_| {
            tell.send(()).unwrap();
            wait.recv().unwrap();
        });
    });
    held.recv().unwrap();
    let mut hello = peer_hello(&pad.name);
    if let Control::Hello { code, .. } = &mut hello {
        *code = Some(link.code);
    }
    let mut theirs = open(addr, &[]).await;
    say(&mut theirs, &encoded(&hello)).await;
    // Nothing shows that they have been let in and are waiting, so long
    // enough for it on a busy machine. On this thread's own clock: the
    // runtime's is kept by whichever worker is free to, and theirs may be the
    // one waiting for the room, which is let go only after this. One run in
    // five never ended on two busy processors, and two of CI's (29 December).
    std::thread::sleep(Duration::from_secs(1));
    // Revoked now: whoever is in the room is closed, and they are not in it.
    relay
        .state
        .accounts
        .revoke_link(owner, &pad.name, link.id)
        .unwrap();
    go.send(()).unwrap();
    room.join().unwrap();
    let told = next_control(&mut theirs).await;
    assert!(
        matches!(&told, Some(Control::Error { code, .. }) if code == "changed"),
        "{told:?}"
    );
    let here = relay
        .state
        .registry
        .with(&pad.name, |s| s.participants().len());
    assert_eq!(here, Some(1), "and only the owner is in the room");
}

// ------------------------------------------------- what is left behind

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pad_whose_files_could_not_be_removed_is_deleted_and_they_go_later() {
    // The page was told the pad was not deleted, when it was; whoever was in
    // it stayed; and its files were in the store for good.
    let relay = Relay::new(ORIGIN);
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Link, Edit::Code);
    relay.state.accounts.record_size(&pad.name, 17, 1).unwrap();
    let addr = relay.serve().await;
    let mut reader = open(addr, &[]).await;
    say(&mut reader, &encoded(&peer_hello(&pad.name))).await;
    let welcome = next_control(&mut reader).await;
    assert!(
        matches!(welcome, Some(Control::Welcome { .. })),
        "{welcome:?}"
    );

    relay.break_store();
    let gone = request(
        "DELETE",
        &format!("/api/my/pads/{}", pad.name),
        &from_our_page(&cookie),
        Body::empty(),
    );
    let gone = relay.call(gone).await;
    assert_eq!(gone.status, StatusCode::NO_CONTENT, "{}", gone.body);
    let told = next_control(&mut reader).await;
    assert!(matches!(told, Some(Control::Closed { .. })), "{told:?}");

    let tidy = || crate::http_accounts::tidy(&relay.state.accounts, &relay.state.pads);
    tidy();
    relay.mend_store();
    assert!(relay.state.pads.get(&pad.name).unwrap().is_some());
    tidy();
    assert!(relay.state.pads.get(&pad.name).unwrap().is_none());
    assert!(relay
        .state
        .accounts
        .deleted_with_files()
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn nothing_about_an_account_is_kept_by_a_browser() {
    let relay = Relay::new(ORIGIN);
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Link, Edit::Code);
    let mine = [("cookie", cookie.as_str()), ("origin", ORIGIN)];
    for path in [
        "/api/me",
        "/api/my/pads",
        &format!("/api/my/pads/{}", pad.name),
        "/api/billing",
    ] {
        let answer = relay.call(get(path, &mine)).await;
        assert_eq!(answer.status, StatusCode::OK, "{path}");
        assert_eq!(answer.headers[header::CACHE_CONTROL], "no-store", "{path}");
    }
}

#[tokio::test]
async fn the_operator_s_view_is_answered_as_a_path_that_names_nothing() {
    let relay = Relay::new(ORIGIN);
    let (_, cookie) = relay.signed_in("1");
    let mine = [("cookie", cookie.as_str()), ("origin", ORIGIN)];
    let nothing = relay.call(get("/api/nothing/here", &mine)).await;
    let view = relay.call(get("/api/admin/stats", &mine)).await;
    assert_eq!((view.status, view.body), (nothing.status, nothing.body));
}

// ------------------------------------------------------- signing in and out

#[tokio::test]
async fn signing_out_says_when_it_could_not() {
    // It answered 204 and cleared the cookie whatever happened: signed out,
    // to look at, with a sign-in that worked for whoever had a copy of it.
    let relay = Relay::new(ORIGIN);
    let (_, cookie) = relay.signed_in("1");
    let out = || {
        request(
            "POST",
            "/auth/logout",
            &from_our_page(&cookie),
            Body::empty(),
        )
    };
    relay.break_sessions();
    let failed = relay.call(out()).await;
    assert_eq!(failed.status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(failed.headers.get(header::SET_COOKIE).is_none());
    assert!(
        !failed.body.contains("sessions"),
        "the database's own words: {}",
        failed.body
    );
    let done = Relay::new(ORIGIN);
    let (_, cookie) = done.signed_in("1");
    let out = request(
        "POST",
        "/auth/logout",
        &from_our_page(&cookie),
        Body::empty(),
    );
    assert_eq!(done.call(out).await.status, StatusCode::NO_CONTENT);
}

/// GitHub, for as much of it as a sign-in asks: how many have asked for a
/// token, each answered once `answer` has a permit for it.
#[derive(Clone)]
struct GitHub {
    asked: Arc<AtomicUsize>,
    answer: Arc<tokio::sync::Semaphore>,
}

async fn github(answers: usize) -> (String, GitHub) {
    let hub = GitHub {
        asked: Default::default(),
        answer: Arc::new(tokio::sync::Semaphore::new(answers)),
    };
    let app = axum::Router::new()
        .route(
            "/token",
            on_post(|State(hub): State<GitHub>| async move {
                hub.asked.fetch_add(1, Ordering::SeqCst);
                let _answered = hub.answer.acquire().await;
                axum::Json(json!({ "access_token": "t" }))
            }),
        )
        .route(
            "/user",
            on_get(|| async { axum::Json(json!({ "id": 1, "login": "ana" })) }),
        )
        .with_state(hub.clone());
    (stand_in(app).await, hub)
}

/// Begin a sign-in, and what its browser asks for once the provider has sent
/// it back, holding `also` as a cookie beside the sign-in's own.
async fn callback(relay: &Relay, also: &str) -> Request<Body> {
    let begun = relay
        .call(get("/auth/github/start?next=/dashboard", &[]))
        .await;
    assert_eq!(begun.status, StatusCode::SEE_OTHER, "{}", begun.body);
    let to = begun.headers[header::LOCATION].to_str().unwrap();
    let state = to.split("&state=").nth(1).unwrap();
    let state = state.split('&').next().unwrap();
    let kept = begun.headers[header::SET_COOKIE].to_str().unwrap();
    let kept = kept.split(';').next().unwrap();
    get(
        &format!("/auth/github/callback?code=c&state={state}"),
        &[("cookie", &format!("{kept}; {also}"))],
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_few_sign_ins_are_finished_at_once_and_the_rest_are_told_to_try_again() {
    // Each waits on the provider, on a thread every pad's reads and saves
    // want too: enough of them, and no pad could be read.
    let (api, hub) = github(0).await;
    let relay = Arc::new(Relay::new(ORIGIN).with_github_at(&api));
    let mut callbacks = Vec::new();
    for _ in 0..20 {
        callbacks.push(sent(&relay, callback(&relay, "").await));
    }
    // The provider answers none of them until those without a place have
    // stopped waiting for one.
    let asked = || hub.asked.load(Ordering::SeqCst);
    let turned_away = || callbacks.iter().filter(|c| c.is_finished()).count();
    let settled = soon(|| asked() == 8 && turned_away() == 12).await;
    assert!(settled, "{} asked, {} not", asked(), turned_away());
    hub.answer.add_permits(20);
    let (mut done, mut busy) = (0, 0);
    for one in callbacks {
        let answer = one.await.unwrap();
        assert_eq!(answer.status, StatusCode::SEE_OTHER);
        match answer.headers[header::LOCATION].to_str().unwrap() {
            "/dashboard" => done += 1,
            "/dashboard?signin=busy" => busy += 1,
            other => panic!("sent to {other}"),
        }
    }
    assert_eq!((done, busy), (8, 12));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sign_in_ends_the_one_it_takes_the_place_of() {
    // Its cookie is written over, so nobody can sign it out; it was good for
    // the rest of its thirty days.
    let (api, _) = github(100).await;
    let relay = Relay::new(ORIGIN).with_github_at(&api);
    let (_, before) = relay.signed_in("1");
    let (_, elsewhere) = relay.signed_in("1");
    let signed_in = async |cookie: &str| {
        let me = [("cookie", cookie), ("origin", ORIGIN)];
        relay.call(get("/api/me", &me)).await.json()["user"].is_object()
    };
    assert!(signed_in(&before).await && signed_in(&elsewhere).await);
    let answer = relay.call(callback(&relay, &before).await).await;
    assert_eq!(answer.headers[header::LOCATION], "/dashboard");
    let mut set = answer.headers.get_all(header::SET_COOKIE).iter();
    let now = set.next().unwrap().to_str().unwrap();
    let now = now.split(';').next().unwrap();
    assert!(signed_in(now).await);
    assert!(!signed_in(&before).await, "the one it replaced still works");
    assert!(signed_in(&elsewhere).await, "another browser's is its own");
    // A sign-in that does not finish ends nothing.
    let failed = get(
        "/auth/github/callback?error=access_denied",
        &[("cookie", now)],
    );
    relay.call(failed).await;
    assert!(signed_in(now).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sign_in_that_cannot_be_kept_goes_back_and_says_so() {
    // It ended on a line of text at the callback's address, with SQLite's own
    // words in it and no way back.
    let (api, _) = github(100).await;
    let relay = Relay::new(ORIGIN).with_github_at(&api);
    let request = callback(&relay, "").await;
    relay.break_sessions();
    let answer = relay.call(request).await;
    assert_eq!(answer.status, StatusCode::SEE_OTHER, "{}", answer.body);
    assert_eq!(answer.headers[header::LOCATION], "/dashboard?signin=store");
}

// ------------------------------------------------------------------ paying

/// What a stand-in for Razorpay has been asked for, and what it waits on
/// before it says how a payment stands.
struct Razorpay {
    made: AtomicUsize,
    asked: AtomicUsize,
    answers: tokio::sync::Semaphore,
}

/// Razorpay, which takes `slow` to make a link, and says of every link that
/// it was paid — at once, given `answers`, or when it is.
async fn razorpay(slow: Duration, answers: usize) -> (crate::billing::Razorpay, Arc<Razorpay>) {
    let theirs = Arc::new(Razorpay {
        made: AtomicUsize::new(0),
        asked: AtomicUsize::new(0),
        answers: tokio::sync::Semaphore::new(answers),
    });
    let app = axum::Router::new()
        .route(
            "/v1/payment_links",
            on_post(move |State(their): State<Arc<Razorpay>>| async move {
                tokio::time::sleep(slow).await;
                let id = format!("plink_{}", their.made.fetch_add(1, Ordering::SeqCst));
                let url = format!("https://rzp.io/i/{id}");
                axum::Json(json!({ "id": id, "short_url": url }))
            }),
        )
        .route(
            "/v1/payment_links/{id}",
            on_get(
                |axum::extract::Path(id): axum::extract::Path<String>,
                 State(their): State<Arc<Razorpay>>| async move {
                    their.asked.fetch_add(1, Ordering::SeqCst);
                    their.answers.acquire().await.unwrap().forget();
                    axum::Json(json!({
                        "id": id,
                        "status": "paid",
                        "amount_paid": 9900,
                        "payments": [{ "payment_id": format!("pay_{id}"), "status": "captured" }],
                    }))
                },
            ),
        )
        .with_state(theirs.clone());
    let api = stand_in(app).await;
    let razorpay = crate::billing::Razorpay::new("rzp_test_k", "s", None, &api);
    (razorpay, theirs)
}

fn pay(cookie: &str) -> Request<Body> {
    request(
        "POST",
        "/api/billing/checkout",
        &from_our_page(cookie),
        Body::empty(),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn thirty_presses_of_pay_make_one_link() {
    let (razorpay, theirs) = razorpay(Duration::from_millis(300), 0).await;
    let relay = Arc::new(Relay::new(ORIGIN).with_razorpay(razorpay));
    let (_, cookie) = relay.signed_in("1");
    let presses: Vec<_> = (0..30).map(|_| sent(&relay, pay(&cookie))).collect();
    let mut answers = std::collections::BTreeMap::new();
    for press in presses {
        *answers.entry(press.await.unwrap().status).or_insert(0) += 1;
    }
    assert_eq!(theirs.made.load(Ordering::SeqCst), 1, "{answers:?}");
    assert_eq!(answers[&StatusCode::CREATED], 1);
    assert_eq!(answers[&StatusCode::CONFLICT], 29);
    // And the next press is that same payment.
    let again = relay.call(pay(&cookie)).await;
    assert_eq!(again.status, StatusCode::OK, "{}", again.body);
    assert_eq!(again.json()["url"], "https://rzp.io/i/plink_0");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn money_that_came_in_unheard_of_is_found_without_anybody_looking() {
    // A payment was asked after only while whoever began it was looking at
    // /pricing, and only for a day: paid with the tab closed and no webhook,
    // it bought nothing, and the page said that no money had been taken.
    let (razorpay, _) = razorpay(Duration::ZERO, 1).await;
    let relay = Relay::new(ORIGIN).with_razorpay(razorpay);
    let (ana, cookie) = relay.signed_in("1");
    let begun = relay.call(pay(&cookie)).await;
    assert_eq!(begun.status, StatusCode::CREATED, "{}", begun.body);
    // Its link may still be paid: the page is what looks, and the relay waits.
    crate::http_billing::ask_after_unfinished(&relay.state).await;
    assert_eq!(relay.state.accounts.standing(ana).paid_until, None);
    relay.age_payments(3 * 24 * 60 * 60);
    crate::http_billing::ask_after_unfinished(&relay.state).await;
    let standing = relay.state.accounts.standing(ana);
    assert_eq!(standing.plan, crate::plan::Plan::Paid);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_slow_razorpay_does_not_hold_the_page_and_is_heard_all_the_same() {
    let (razorpay, theirs) = razorpay(Duration::ZERO, 0).await;
    let relay = Relay::new(ORIGIN).with_razorpay(razorpay);
    let (ana, cookie) = relay.signed_in("1");
    let (accounts, now) = (&relay.state.accounts, crate::accounts::now());
    let price = relay.state.billing.price;
    for n in 0..3 {
        // Of three different hours, since only one is begun at a time.
        let (reference, at) = (format!("ajar-{n}"), now - 3600 * (n + 1));
        accounts.begin_payment(ana, &reference, price, at).unwrap();
        accounts
            .payment_linked(&reference, &format!("plink_{n}"), "https://rzp.io/i/x")
            .unwrap();
    }
    let mine = [("cookie", cookie.as_str()), ("origin", ORIGIN)];
    let began = std::time::Instant::now();
    let page = relay.call(get("/api/billing", &mine)).await;
    let took = began.elapsed();
    assert_eq!(page.json()["plan"], "free");
    // Razorpay has said nothing yet, and a question to it is given up on
    // after ten seconds.
    assert!(took < Duration::from_secs(8), "the page waited {took:?}");
    // All three were asked together, and what is said once the page has
    // stopped waiting counts.
    let asked = || theirs.asked.load(Ordering::SeqCst);
    assert!(soon(|| asked() == 3).await, "asked about {}", asked());
    theirs.answers.add_permits(3);
    let paid = || accounts.takings(1, now).unwrap().payments;
    assert!(soon(|| paid() == 3).await, "{} counted", paid());
}
