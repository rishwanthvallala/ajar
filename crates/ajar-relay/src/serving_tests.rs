//! The relay as a page or an agent meets it: requests through its router, and
//! sockets to it served on a port, each test with a store and an accounts
//! database of its own.
//!
//! The unit tests beside each module check what a store or a lookup answers;
//! these check what a caller is then told, which is where a failed lookup
//! used to become an open pad and a cookie from someone else's page used to
//! become its owner.

use std::net::SocketAddr;
use std::sync::Arc;

use ajar_proto::{Channel, Control, Frame, Role, TARGET_ALL};
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap, Request, StatusCode};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tower::ServiceExt;

use crate::accounts::{Edit, PadInfo, View};
use crate::AppState;

/// A directory that is gone when the test is.
struct Dir(std::path::PathBuf);

impl Dir {
    fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!(
            "ajar-serving-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        Dir(path)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Where a test's requests come from.
pub const CALLER: SocketAddr = SocketAddr::new(
    std::net::IpAddr::V4(std::net::Ipv4Addr::new(198, 51, 100, 7)),
    40_000,
);

pub struct Relay {
    pub state: AppState,
    dir: Dir,
}

/// What a request was answered with.
pub struct Answer {
    pub status: StatusCode,
    pub headers: HeaderMap,
    /// The body as it was sent, for what is not text.
    pub raw: Vec<u8>,
    pub body: String,
}

impl Answer {
    pub fn json(&self) -> serde_json::Value {
        serde_json::from_str(&self.body).unwrap_or_else(|e| panic!("not JSON ({e}): {}", self.body))
    }
}

impl Relay {
    /// A relay whose public origin is `origin`, as `AJAR_PUBLIC_ORIGIN` would
    /// set it: empty for a development relay.
    pub fn new(origin: &str) -> Self {
        Self::with_ceiling(origin, u64::MAX)
    }

    /// The same, its pad store refusing past `ceiling` bytes.
    pub fn with_ceiling(origin: &str, ceiling: u64) -> Self {
        let limits = crate::pad::Limits {
            store_bytes: ceiling,
            ..Default::default()
        };
        Self::with_plans(
            origin,
            crate::plan::Tiered {
                free: limits,
                paid: limits,
            },
            "",
        )
    }

    /// A relay whose pads are held to these limits on each plan, and whose
    /// paid accounts are `paid`, as `AJAR_PAID_ACCOUNTS` would name them.
    pub fn with_plans(
        origin: &str,
        limits: crate::plan::Tiered<crate::pad::Limits>,
        paid: &str,
    ) -> Self {
        Self::with_tiers(origin, limits, limits.free, paid)
    }

    /// The same, with what a free account's pad is held to apart from what
    /// a pad nobody owns is.
    pub fn with_tiers(
        origin: &str,
        limits: crate::plan::Tiered<crate::pad::Limits>,
        owned: crate::pad::Limits,
        paid: &str,
    ) -> Self {
        let dir = Dir::new();
        let pads = Arc::new(
            crate::pad::Store::open(dir.0.join("pads"), limits.free)
                .unwrap()
                .with_owned(owned)
                .with_paid(limits.paid),
        );
        let accounts = Arc::new(
            crate::accounts::Accounts::open(&dir.0.join("accounts.db"))
                .unwrap()
                .with_paid(crate::plan::PaidList::parse(paid)),
        );
        let state = AppState {
            registry: Arc::new(crate::session::Registry::new()),
            quota: Arc::new(crate::quota::Quota::new()),
            pads,
            writing: Arc::new(tokio::sync::Semaphore::new(crate::WRITE_PERMITS)),
            receiving: Arc::new(tokio::sync::Semaphore::new(crate::PAD_BODY_BUDGET)),
            body_idle: crate::BODY_IDLE,
            reading: Arc::new(tokio::sync::Semaphore::new(crate::MAX_CONCURRENT_PAD_READS)),
            growth: Arc::new(crate::quota::Growth::new(u64::MAX)),
            trust_forwarded: false,
            accounts,
            auth: Arc::new(crate::auth::Auth::for_tests(origin)),
            account_writes: Default::default(),
            file_edits: Default::default(),
            writing_from: Default::default(),
            names: Default::default(),
            claims: Default::default(),
            started: std::time::Instant::now(),
            usage: Arc::new(crate::usage::Usage::in_memory()),
            billing: Arc::new(crate::billing::Billing {
                razorpay: None,
                price: crate::billing::Price::inr(99, 30),
                origin: origin.to_string(),
            }),
            traffic: Default::default(),
        };
        Relay { state, dir }
    }

    /// The same relay, taking payments through this Razorpay.
    pub fn with_razorpay(mut self, razorpay: crate::billing::Razorpay) -> Self {
        let origin = self.state.billing.origin.clone();
        self.state.billing = Arc::new(crate::billing::Billing {
            razorpay: Some(razorpay),
            price: crate::billing::Price::inr(99, 30),
            origin,
        });
        self
    }

    /// The same relay, signing people in through a GitHub at `api`.
    pub fn with_github_at(mut self, api: &str) -> Self {
        let auth = crate::auth::Auth::for_tests(&self.state.billing.origin);
        self.state.auth = Arc::new(auth.with_github_at(api));
        self
    }

    /// A request through the router, as from [`CALLER`].
    pub async fn call(&self, request: Request<Body>) -> Answer {
        self.call_with(None, request).await
    }

    /// The same, with the web client's files served from `web`.
    pub async fn call_with(&self, web: Option<&str>, mut request: Request<Body>) -> Answer {
        request.extensions_mut().insert(ConnectInfo(CALLER));
        let response = crate::router(self.state.clone(), web)
            .oneshot(request)
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        Answer {
            status,
            headers,
            body: String::from_utf8_lossy(&bytes).into_owned(),
            raw: bytes.to_vec(),
        }
    }

    /// A request through the router as from another address than [`CALLER`],
    /// for a relay that trusts what the front says of who it is
    /// (`trust_forwarded`).
    pub async fn call_from(&self, address: &str, mut request: Request<Body>) -> Answer {
        request
            .headers_mut()
            .insert("x-forwarded-for", address.parse().unwrap());
        self.call(request).await
    }

    /// The router on a port of its own, for sockets.
    pub async fn serve(&self) -> SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = crate::router(self.state.clone(), None);
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });
        addr
    }

    /// Somebody signed in: their id and the `Cookie` header their browser
    /// would send.
    pub fn signed_in(&self, who: &str) -> (i64, String) {
        let user = self
            .state
            .accounts
            .sign_in("github", who, None, who)
            .unwrap();
        let token = self.state.accounts.new_session(user.id).unwrap();
        let name = if self.state.auth.secure() {
            "__Host-ajar"
        } else {
            "ajar"
        };
        (user.id, format!("{name}={token}"))
    }

    /// A pad `owner` owns, with these settings and one file in it.
    pub fn owned_pad(&self, owner: i64, view: View, edit: Edit) -> PadInfo {
        let pad = self
            .state
            .accounts
            .create_pad(owner, &|_| false, None)
            .unwrap();
        self.state
            .accounts
            .change_access(owner, &pad.name, Some(view), Some(edit))
            .unwrap();
        self.state.pads.pin(&pad.name);
        self.state
            .pads
            .write(&pad.name, &[put("secret.txt", "the owner's words")])
            .unwrap();
        pad
    }

    /// Break the accounts database the way a fault would: the table every
    /// access decision reads is no longer there. From a connection of its
    /// own, as a corrupted or half-migrated file would look to the relay's.
    pub fn break_accounts(&self) {
        let db = rusqlite::Connection::open(self.dir.0.join("accounts.db")).unwrap();
        db.execute_batch("ALTER TABLE pads RENAME TO pads_unreadable")
            .unwrap();
    }

    /// The same for the pad store's database.
    pub fn break_store(&self) {
        let db = rusqlite::Connection::open(self.dir.0.join("pads").join("store.db")).unwrap();
        db.execute_batch("ALTER TABLE pads RENAME TO pads_unreadable")
            .unwrap();
    }

    /// And as it was again.
    pub fn mend_store(&self) {
        let db = rusqlite::Connection::open(self.dir.0.join("pads").join("store.db")).unwrap();
        db.execute_batch("ALTER TABLE pads_unreadable RENAME TO pads")
            .unwrap();
    }

    /// The table of sign-ins broken in the same way, and nothing else.
    pub fn break_sessions(&self) {
        let db = rusqlite::Connection::open(self.dir.0.join("accounts.db")).unwrap();
        db.execute_batch("ALTER TABLE sessions RENAME TO sessions_unreadable")
            .unwrap();
    }

    /// Every payment made so far was begun `secs` earlier than it was.
    pub fn age_payments(&self, secs: i64) {
        let db = rusqlite::Connection::open(self.dir.0.join("accounts.db")).unwrap();
        db.execute(
            "UPDATE payments SET created = created - ?1, expires = expires - ?1, checked = 0",
            [secs],
        )
        .unwrap();
    }

    /// Every sign-in made so far runs out `secs` from now, as if it had been
    /// made thirty days less that ago.
    pub fn expire_sign_ins_in(&self, secs: i64) {
        let db = rusqlite::Connection::open(self.dir.0.join("accounts.db")).unwrap();
        db.execute(
            "UPDATE sessions SET expires = CAST(strftime('%s', 'now') AS INTEGER) + ?1",
            [secs],
        )
        .unwrap();
    }
}

pub fn put(path: &str, content: &str) -> crate::pad::Write {
    serde_json::from_value(serde_json::json!({ "path": path, "content": content })).unwrap()
}

pub fn get(uri: &str, headers: &[(&str, &str)]) -> Request<Body> {
    request("GET", uri, headers, Body::empty())
}

pub fn request(method: &str, uri: &str, headers: &[(&str, &str)], body: Body) -> Request<Body> {
    let mut r = Request::builder().method(method).uri(uri);
    for (k, v) in headers {
        r = r.header(*k, *v);
    }
    r.body(body).unwrap()
}

pub fn write(name: &str, headers: &[(&str, &str)], writes: serde_json::Value) -> Request<Body> {
    let mut all = vec![("content-type", "application/json")];
    all.extend_from_slice(headers);
    request(
        "PUT",
        &format!("/api/pad/{name}"),
        &all,
        Body::from(serde_json::json!({ "writes": writes }).to_string()),
    )
}

/// A peer's hello to a pad's room.
pub fn peer_hello(pad: &str) -> Control {
    Control::Hello {
        session: pad.to_string(),
        role: Role::Peer,
        locked: false,
        protocol: ajar_proto::PROTOCOL_VERSION,
        code: None,
        host_key: None,
        resume: None,
        admitted: Vec::new(),
    }
}

pub type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// A socket opened with these headers, before it has said anything.
pub async fn open(addr: SocketAddr, headers: &[(&str, &str)]) -> Socket {
    let mut request = format!("ws://{addr}/ws").into_client_request().unwrap();
    for (k, v) in headers {
        request.headers_mut().insert(
            axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
            v.parse().unwrap(),
        );
    }
    let (socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    socket
}

pub async fn say(socket: &mut Socket, frame: &[u8]) {
    socket
        .send(Message::Binary(frame.to_vec().into()))
        .await
        .unwrap();
}

/// The next control frame the relay sends, or none if it closes the socket
/// first. Ten seconds of silence is a failure.
pub async fn next_control(socket: &mut Socket) -> Option<Control> {
    let wait = std::time::Duration::from_secs(10);
    loop {
        match tokio::time::timeout(wait, socket.next()).await {
            Ok(Some(Ok(Message::Binary(bytes)))) => {
                let frame = Frame::decode(&bytes).unwrap();
                if frame.channel == Channel::Control {
                    return Some(frame.parse_json().unwrap());
                }
            }
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => return None,
            Ok(Some(Ok(_))) => continue,
            Err(_) => panic!("the relay said nothing for {wait:?}"),
        }
    }
}

/// Open a socket with these headers, send `hello` as its first frame, and
/// say what the relay answered: a welcome or an error.
pub async fn knock(addr: SocketAddr, headers: &[(&str, &str)], hello: &[u8]) -> Control {
    let mut socket = open(addr, headers).await;
    say(&mut socket, hello).await;
    next_control(&mut socket)
        .await
        .expect("the relay closed the socket without answering the hello")
}

pub fn encoded(hello: &Control) -> Vec<u8> {
    Frame::json(Channel::Control, TARGET_ALL, hello)
        .unwrap()
        .encode()
}

fn refused_with(answer: &Control) -> Option<&str> {
    match answer {
        Control::Error { code, .. } => Some(code),
        _ => None,
    }
}

fn welcomed(answer: &Control) -> bool {
    matches!(answer, Control::Welcome { .. })
}

// ------------------------------------------------- B01: lookups fail closed

#[tokio::test]
async fn a_broken_accounts_database_opens_no_pad_to_anyone() {
    // Audit B01: an SQL error in the ownership lookup was read as "no row",
    // which is an anonymous pad — editable by everyone. A private pad's file
    // was then served, and written, to a stranger.
    let relay = Relay::new("");
    let (owner, _) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Owner, Edit::Owner);
    let path = format!("/api/pad/{}", pad.name);
    assert_eq!(
        relay.call(get(&path, &[])).await.status,
        StatusCode::FORBIDDEN
    );

    relay.break_accounts();

    let read = relay.call(get(&path, &[])).await;
    assert_eq!(
        read.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{}",
        read.body
    );
    assert!(!read.body.contains("the owner's words"), "{}", read.body);
    let written = relay
        .call(write(
            &pad.name,
            &[],
            serde_json::json!([{ "path": "secret.txt", "content": "a stranger's" }]),
        ))
        .await;
    assert_eq!(written.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        relay.state.pads.get(&pad.name).unwrap().unwrap().files["secret.txt"].content,
        "the owner's words",
        "a write landed on a lookup that failed"
    );
    for route in ["history", "run"] {
        let answer = relay.call(get(&format!("{path}/{route}"), &[])).await;
        assert_eq!(answer.status, StatusCode::SERVICE_UNAVAILABLE, "{route}");
    }
    let kept = relay
        .call(request(
            "POST",
            &format!("{path}/history"),
            &[],
            Body::empty(),
        ))
        .await;
    assert_eq!(kept.status, StatusCode::SERVICE_UNAVAILABLE);
    // A preview card says nothing of it either.
    let card = relay
        .call(get(&format!("/api/unfurl/{}", pad.name), &[]))
        .await;
    assert!(!card.body.contains("secret.txt"), "{}", card.body);

    // And its room lets nobody in.
    let addr = relay.serve().await;
    let answer = knock(addr, &[], &encoded(&peer_hello(&pad.name))).await;
    assert_eq!(refused_with(&answer), Some("unavailable"), "{answer:?}");
}

// ---------------------------------- B02: a cookie counts only from our pages

#[tokio::test]
async fn a_socket_from_another_page_is_not_its_owner() {
    // Audit B02: the preview origin is the same site as the pad, so a page
    // running there could open a socket to the pad with the owner's cookie
    // and be let into a private pad's room as its owner.
    let origin = "http://127.0.0.1:5214";
    let relay = Relay::new(origin);
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Owner, Edit::Owner);
    let addr = relay.serve().await;
    let hello = encoded(&peer_hello(&pad.name));

    let ours = knock(addr, &[("cookie", &cookie), ("origin", origin)], &hello).await;
    assert!(welcomed(&ours), "the owner's own page: {ours:?}");
    let program = knock(addr, &[("cookie", &cookie)], &hello).await;
    assert!(
        welcomed(&program),
        "no Origin is a program, not a page: {program:?}"
    );
    for foreign in [
        "https://preview.rishwanth.dev",
        "null",
        "http://127.0.0.1:5215",
    ] {
        let theirs = knock(addr, &[("cookie", &cookie), ("origin", foreign)], &hello).await;
        assert_eq!(
            refused_with(&theirs),
            Some("private"),
            "a socket from {foreign} was let in on the owner's cookie: {theirs:?}"
        );
    }
    // Not refused for coming from elsewhere: answered as anyone would be.
    relay
        .state
        .accounts
        .change_access(owner, &pad.name, Some(View::Link), Some(Edit::Owner))
        .unwrap();
    let anyone = knock(
        addr,
        &[
            ("cookie", &cookie),
            ("origin", "https://preview.rishwanth.dev"),
        ],
        &hello,
    )
    .await;
    assert!(welcomed(&anyone), "a pad anyone may view: {anyone:?}");
}

#[tokio::test]
async fn without_a_public_origin_a_cookie_counts_as_it_always_has() {
    let relay = Relay::new("");
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Owner, Edit::Owner);
    let addr = relay.serve().await;
    let answer = knock(
        addr,
        &[("cookie", &cookie), ("origin", "http://localhost:5175")],
        &encoded(&peer_hello(&pad.name)),
    )
    .await;
    assert!(welcomed(&answer), "{answer:?}");
}

#[tokio::test]
async fn a_request_from_another_page_is_answered_as_nobody() {
    // The HTTP side of B02. A PUT from another origin is stopped by the
    // browser's preflight; keeping a version is a POST with no body, which
    // is not, and same-site pages bring the cookie with it.
    let origin = "https://code.rishwanth.dev";
    let relay = Relay::new(origin);
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Owner, Edit::Owner);
    let path = format!("/api/pad/{}", pad.name);
    let ours: &[(&str, &str)] = &[("cookie", &cookie), ("origin", origin)];
    let preview: &[(&str, &str)] = &[
        ("cookie", &cookie),
        ("origin", "https://preview.rishwanth.dev"),
        ("sec-fetch-site", "same-site"),
    ];

    let read = relay.call(get(&path, &[("cookie", &cookie)])).await;
    assert_eq!(
        read.status,
        StatusCode::OK,
        "a same-origin read sends no Origin"
    );
    assert_eq!(read.json()["access"]["role"], "owner");
    for (method, route) in [("POST", "/history"), ("GET", "/history"), ("GET", "")] {
        let from_preview = relay
            .call(request(
                method,
                &format!("{path}{route}"),
                preview,
                Body::empty(),
            ))
            .await;
        assert_eq!(
            from_preview.status,
            StatusCode::FORBIDDEN,
            "{method} {route} from the preview origin"
        );
        let from_ours = relay
            .call(request(
                method,
                &format!("{path}{route}"),
                ours,
                Body::empty(),
            ))
            .await;
        assert!(
            from_ours.status.is_success(),
            "{method} {route}: {}",
            from_ours.body
        );
    }
    // A browser that hides our own Origin as `null` still says same-origin.
    let hidden = relay
        .call(request(
            "POST",
            &format!("{path}/history"),
            &[
                ("cookie", &cookie),
                ("origin", "null"),
                ("sec-fetch-site", "same-origin"),
            ],
            Body::empty(),
        ))
        .await;
    assert!(hidden.status.is_success(), "{}", hidden.body);
    let me = relay.call(get("/api/me", preview)).await;
    assert_eq!(me.json()["user"], serde_json::Value::Null);
}

// ------------------------ B06: an owner is one for as long as the sign-in

#[tokio::test]
async fn an_owner_is_let_go_when_the_sign_in_runs_out() {
    // Audit B06: a sign-in was asked about at the socket's upgrade and never
    // again, so an owner's page kept its place in a private room — sending
    // and receiving — after the same cookie had stopped opening anything
    // over HTTP.
    let relay = Relay::new("");
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Owner, Edit::Code);
    let code = relay
        .state
        .accounts
        .pad_of(owner, &pad.name)
        .unwrap()
        .links
        .into_iter()
        .find(|l| l.role == crate::accounts::Role::Editor)
        .unwrap()
        .code;
    relay.expire_sign_ins_in(2);
    let addr = relay.serve().await;

    let mut mine = open(addr, &[("cookie", &cookie)]).await;
    say(&mut mine, &encoded(&peer_hello(&pad.name))).await;
    let welcome = next_control(&mut mine).await;
    assert!(
        matches!(welcome, Some(Control::Welcome { .. })),
        "{welcome:?}"
    );
    // Someone with the edit link, who stays.
    let mut with_link = peer_hello(&pad.name);
    if let Control::Hello { code: c, .. } = &mut with_link {
        *c = Some(code);
    }
    let mut theirs = open(addr, &[]).await;
    say(&mut theirs, &encoded(&with_link)).await;
    let welcome = next_control(&mut theirs).await;
    assert!(
        matches!(welcome, Some(Control::Welcome { .. })),
        "{welcome:?}"
    );
    let room = || {
        relay
            .state
            .registry
            .with(&pad.name, |s| (s.guests.len(), s.owners.len()))
    };
    assert_eq!(room(), Some((2, 1)));

    let started = std::time::Instant::now();
    let reason = loop {
        match next_control(&mut mine).await {
            Some(Control::Closed { reason }) => break reason,
            Some(_) => continue,
            None => panic!("the owner's socket closed without saying why"),
        }
    };
    assert!(reason.contains("expired"), "{reason}");
    assert!(
        started.elapsed() < std::time::Duration::from_secs(5),
        "let go {:?} after the sign-in ran out",
        started.elapsed()
    );
    assert_eq!(room(), Some((1, 0)), "the owner goes and the editor stays");
    // As the HTTP side says, and as the page is when it comes back.
    let read = relay
        .call(get(
            &format!("/api/pad/{}", pad.name),
            &[("cookie", &cookie)],
        ))
        .await;
    assert_eq!(read.status, StatusCode::FORBIDDEN);
    let again = knock(
        addr,
        &[("cookie", &cookie)],
        &encoded(&peer_hello(&pad.name)),
    )
    .await;
    assert_eq!(refused_with(&again), Some("private"), "{again:?}");
}

#[tokio::test]
async fn signing_out_before_the_hello_lets_no_owner_in() {
    // Audit B06's second probe: a socket opened while signed in, then the
    // sign-out, then the hello. Signing out closed every owner the room
    // knew, and this one it did not know yet; it then came in as owner.
    let relay = Relay::new("");
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Owner, Edit::Owner);
    let addr = relay.serve().await;

    let mut socket = open(addr, &[("cookie", &cookie)]).await;
    let out = relay
        .call(request(
            "POST",
            "/auth/logout",
            &[("cookie", &cookie), ("x-ajar", "1")],
            Body::empty(),
        ))
        .await;
    assert_eq!(out.status, StatusCode::NO_CONTENT);
    say(&mut socket, &encoded(&peer_hello(&pad.name))).await;
    let answer = next_control(&mut socket).await.unwrap();
    assert_eq!(refused_with(&answer), Some("signed_out"), "{answer:?}");
    assert_eq!(
        relay.state.registry.with(&pad.name, |s| s.owners.len()),
        None,
        "an owner was let into the room after signing out"
    );
}

// ------------------------------------------------ CORS, and /api/ answering

#[tokio::test]
async fn no_other_site_is_told_it_may_call_the_api() {
    // Every page that calls the API is served from the origin it calls, so
    // nothing here says any other may — `CorsLayer::permissive()` said every
    // site might read every answer and send any header it liked.
    let relay = Relay::new("https://code.rishwanth.dev");
    let preflight = relay
        .call(request(
            "OPTIONS",
            "/api/pad/some-pad",
            &[
                ("origin", "https://evil.example"),
                ("access-control-request-method", "PUT"),
                ("access-control-request-headers", "content-type,x-pad-code"),
            ],
            Body::empty(),
        ))
        .await;
    let read = relay
        .call(get(
            "/api/pad/some-pad",
            &[("origin", "https://evil.example")],
        ))
        .await;
    assert_eq!(read.status, StatusCode::OK);
    for answer in [&preflight, &read] {
        for name in [
            "access-control-allow-origin",
            "access-control-allow-methods",
            "access-control-allow-headers",
        ] {
            assert!(
                !answer.headers.contains_key(name),
                "{name}: {:?}",
                answer.headers.get(name)
            );
        }
    }
}

#[tokio::test]
async fn the_web_clients_files_are_sent_compressed_and_kept_by_what_they_are() {
    let relay = Relay::new("");
    let web = Dir::new();
    std::fs::create_dir_all(web.0.join("assets")).unwrap();
    std::fs::write(web.0.join("index.html"), "<!doctype html>the page").unwrap();
    std::fs::write(web.0.join("assets/app-1a2b.js"), "console.log('whole')").unwrap();
    // Stand-ins for the copies the build leaves: what matters is which is sent.
    std::fs::write(web.0.join("assets/app-1a2b.js.br"), "as-brotli").unwrap();
    std::fs::write(web.0.join("assets/app-1a2b.js.gz"), "as-gzip").unwrap();
    std::fs::write(web.0.join("assets/plain-3c4d.css"), "body{}").unwrap();
    let web = web.0.to_str().unwrap().to_string();
    let ask = |path: &'static str, accepts: &'static str| {
        let relay = &relay;
        let web = web.clone();
        async move {
            let headers: &[(&str, &str)] = if accepts.is_empty() {
                &[]
            } else {
                &[("accept-encoding", accepts)]
            };
            relay.call_with(Some(&web), get(path, headers)).await
        }
    };
    let said = |answer: &Answer, name: header::HeaderName| {
        answer
            .headers
            .get(name)
            .map(|v| v.to_str().unwrap().to_string())
    };
    const FOR_GOOD: &str = "public, max-age=31536000, immutable";

    // A file named for its contents: the smallest copy the browser takes,
    // and never asked for again.
    let br = ask("/assets/app-1a2b.js", "gzip, deflate, br").await;
    assert_eq!(
        (
            br.body.as_str(),
            said(&br, header::CONTENT_ENCODING).as_deref()
        ),
        ("as-brotli", Some("br"))
    );
    assert_eq!(said(&br, header::CACHE_CONTROL).as_deref(), Some(FOR_GOOD));
    assert!(
        said(&br, header::CONTENT_TYPE).is_some_and(|t| t.contains("javascript")),
        "a compressed script is still a script: {:?}",
        br.headers.get(header::CONTENT_TYPE)
    );
    let gz = ask("/assets/app-1a2b.js", "gzip, deflate").await;
    assert_eq!(
        (
            gz.body.as_str(),
            said(&gz, header::CONTENT_ENCODING).as_deref()
        ),
        ("as-gzip", Some("gzip"))
    );
    let whole = ask("/assets/app-1a2b.js", "").await;
    assert_eq!(
        (whole.body.as_str(), said(&whole, header::CONTENT_ENCODING)),
        ("console.log('whole')", None)
    );
    // One with no copy beside it goes as it is, and is kept all the same.
    let plain = ask("/assets/plain-3c4d.css", "gzip, deflate, br").await;
    assert_eq!(
        (plain.body.as_str(), said(&plain, header::CONTENT_ENCODING)),
        ("body{}", None)
    );
    assert_eq!(
        said(&plain, header::CACHE_CONTROL).as_deref(),
        Some(FOR_GOOD)
    );

    // The page, by any of its addresses, is asked about each time.
    for path in ["/", "/j/quiet-ember-4417", "/help"] {
        let page = ask(path, "gzip").await;
        assert_eq!(page.body, "<!doctype html>the page", "{path}");
        assert_eq!(
            said(&page, header::CACHE_CONTROL).as_deref(),
            Some("no-cache"),
            "{path}"
        );
        // And runs its own scripts only, on a relay with no front to say so.
        // Its socket by both schemes: the relay cannot know which it is on.
        let policy = said(&page, header::CONTENT_SECURITY_POLICY).unwrap_or_default();
        for rule in [
            "default-src 'self'",
            "script-src 'self' 'wasm-unsafe-eval'",
            "connect-src 'self' ws: wss:",
            "frame-ancestors 'none'",
        ] {
            assert!(
                policy.split("; ").any(|r| r == rule),
                "{path}: no {rule} in {policy:?}"
            );
        }
    }
    // And so is the page sent for an asset that is not there: a script a
    // deploy removed, kept for a year as the page, would be a broken site
    // for a year.
    let gone = ask("/assets/app-0000.js", "gzip").await;
    assert_eq!(gone.body, "<!doctype html>the page");
    assert_eq!(
        said(&gone, header::CACHE_CONTROL).as_deref(),
        Some("no-cache")
    );
}

#[tokio::test]
async fn a_path_under_api_that_names_nothing_is_not_found() {
    // It fell through to the web client and answered 200 with index.html,
    // which a script reads as success and a browser shows as a page.
    let relay = Relay::new("");
    let web = Dir::new();
    std::fs::write(web.0.join("index.html"), "<!doctype html>the page").unwrap();
    let web = web.0.to_str().unwrap().to_string();
    // (`/api` and `/api/` themselves are the API's guide since 9 December.)
    for path in ["/api/nope", "/api/pad", "/api/pad/a/b/c", "/api/my/nothing"] {
        let answer = relay.call_with(Some(&web), get(path, &[])).await;
        assert_eq!(
            answer.status,
            StatusCode::NOT_FOUND,
            "{path}: {}",
            answer.body
        );
        assert!(!answer.body.contains("the page"), "{path}");
        assert!(
            answer.headers[header::CONTENT_TYPE]
                .to_str()
                .unwrap()
                .starts_with("text/plain"),
            "{path}: {:?}",
            answer.headers.get(header::CONTENT_TYPE)
        );
    }
    // Routes that are there still answer, and a page is still the page.
    let me = relay.call_with(Some(&web), get("/api/me", &[])).await;
    assert_eq!(me.status, StatusCode::OK);
    let page = relay
        .call_with(Some(&web), get("/amber-falcon-river", &[]))
        .await;
    assert_eq!(
        (page.status, page.body.as_str()),
        (StatusCode::OK, "<!doctype html>the page")
    );
}

// ---------------------------------------- B03 and B11: versions and lapsing

#[tokio::test]
async fn a_version_is_read_within_the_bounds_on_reads() {
    // Audit B03: a version was built whole in memory and sent with no read
    // slot and no permit, so nothing bounded how many went out at once.
    let relay = Relay::new("");
    let pads = &relay.state.pads;
    pads.write("p", &[put("a.txt", "first \"one\"\n")]).unwrap();
    let id = pads
        .keep_now("p", crate::plan::Tier::Open)
        .unwrap()
        .unwrap();
    pads.write("p", &[put("a.txt", "second")]).unwrap();
    let path = format!("/api/pad/p/history/{id}");

    let answer = relay.call(get(&path, &[])).await;
    assert_eq!(answer.status, StatusCode::OK, "{}", answer.body);
    assert_eq!(answer.json()["id"], id);
    assert_eq!(
        answer.json()["files"]["a.txt"]["content"],
        "first \"one\"\n"
    );
    assert_eq!(answer.json()["files"]["a.txt"]["encoding"], "utf8");
    assert_eq!(
        answer.headers[header::CONTENT_LENGTH],
        answer.body.len().to_string()
    );

    // Every read slot this address has, held by reads still being sent.
    let slots: Vec<_> = (0..crate::quota::MAX_READS_PER_IP)
        .map(|_| {
            relay
                .state
                .quota
                .claim(
                    CALLER.ip(),
                    std::time::Instant::now(),
                    crate::quota::Kind::Read,
                )
                .unwrap()
        })
        .collect();
    let refused = relay.call(get(&path, &[])).await;
    assert_eq!(
        refused.status,
        StatusCode::TOO_MANY_REQUESTS,
        "a version was read past the address's read slots"
    );
    drop(slots);

    // And every one of the relay's permits: it waits its turn.
    let permits = relay
        .state
        .reading
        .clone()
        .acquire_many_owned(crate::MAX_CONCURRENT_PAD_READS as u32)
        .await
        .unwrap();
    let waiting = tokio::spawn({
        let state = relay.state.clone();
        let path = path.clone();
        async move {
            let mut request = get(&path, &[]);
            request.extensions_mut().insert(ConnectInfo(CALLER));
            crate::router(state, None)
                .oneshot(request)
                .await
                .unwrap()
                .status()
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(
        !waiting.is_finished(),
        "a version was read with no permit free"
    );
    drop(permits);
    assert_eq!(waiting.await.unwrap(), StatusCode::OK);
}

#[tokio::test]
async fn a_lapsed_pad_shows_nothing_of_itself() {
    // Audit B11, as a page asks: a lapsed pad reads as free, and so do its
    // history, its versions and its last run, until the sweep removes them.
    let relay = Relay::new("");
    let pads = &relay.state.pads;
    pads.write("p", &[put("a.txt", "the old owner's")]).unwrap();
    let id = pads
        .keep_now("p", crate::plan::Tier::Open)
        .unwrap()
        .unwrap();
    pads.set_last_run(
        "p",
        &crate::pad::LastRun {
            path: "a.txt".into(),
            command: "cat a.txt".into(),
            exit: 0,
            at_ms: 0,
            output: "the old owner's output".into(),
        },
    )
    .unwrap();
    pads.set_touched("p", crate::pad::LEASE + std::time::Duration::from_secs(60));

    let read = relay.call(get("/api/pad/p", &[])).await;
    assert_eq!(read.json()["exists"], false);
    let history = relay.call(get("/api/pad/p/history", &[])).await;
    assert_eq!(history.json(), serde_json::json!([]));
    let version = relay
        .call(get(&format!("/api/pad/p/history/{id}"), &[]))
        .await;
    assert_eq!(version.status, StatusCode::NOT_FOUND, "{}", version.body);
    let run = relay.call(get("/api/pad/p/run", &[])).await;
    assert_eq!(run.status, StatusCode::NO_CONTENT, "{}", run.body);
    let kept = relay
        .call(request("POST", "/api/pad/p/history", &[], Body::empty()))
        .await;
    assert_eq!(kept.json()["id"], serde_json::Value::Null);
}

// ------------------------------------------- B12: up is not the same as ready

#[tokio::test]
async fn a_deep_health_check_says_whether_the_pad_can_be_used() {
    // Audit B12: `/healthz` said ok from a relay whose every pad request was
    // failing. It still says ok — the deploy waits for exactly that — and
    // `?deep=1` asks both databases.
    for broken in ["accounts", "store"] {
        let relay = Relay::new("");
        let plain = relay.call(get("/healthz", &[])).await;
        assert_eq!((plain.status, plain.body.as_str()), (StatusCode::OK, "ok"));
        let deep = relay.call(get("/healthz?deep=1", &[])).await;
        assert_eq!((deep.status, deep.body.as_str()), (StatusCode::OK, "ready"));

        match broken {
            "accounts" => relay.break_accounts(),
            _ => relay.break_store(),
        }
        let plain = relay.call(get("/healthz", &[])).await;
        assert_eq!(
            (plain.status, plain.body.as_str()),
            (StatusCode::OK, "ok"),
            "liveness is the process, not its databases"
        );
        let deep = relay.call(get("/healthz?deep=1", &[])).await;
        assert_eq!(deep.status, StatusCode::SERVICE_UNAVAILABLE, "{broken}");
        let named = if broken == "accounts" {
            "the accounts database"
        } else {
            "the pad store"
        };
        assert!(deep.body.contains(named), "{broken}: {}", deep.body);
        assert!(deep.body.contains("pads"), "says why: {}", deep.body);
    }
}

// ------------------------------------------------------------- the hello

#[tokio::test]
async fn a_hello_too_big_to_be_one_is_refused_unread() {
    // The first frame was bounded only by the 32 MiB any frame may be, and
    // parsed before the quota had seen the connection.
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let mut big = peer_hello("open-pad");
    if let Control::Hello { code, .. } = &mut big {
        *code = Some("x".repeat(300 * 1024));
    }
    let answer = knock(addr, &[], &encoded(&big)).await;
    assert_eq!(refused_with(&answer), Some("hello_too_big"), "{answer:?}");

    // The biggest a real one gets: a host vouching for more guests than the
    // relay will remember, three times over.
    let hash = |i: usize| format!("{i:064x}");
    let host = Control::Hello {
        session: "quiet-ember-1234".into(),
        role: Role::Host,
        locked: false,
        protocol: ajar_proto::PROTOCOL_VERSION,
        code: None,
        host_key: Some(hash(0)),
        resume: None,
        admitted: (0..3 * crate::session::MAX_ADMITTED).map(hash).collect(),
    };
    let answer = knock(addr, &[], &encoded(&host)).await;
    assert!(welcomed(&answer), "{answer:?}");
    // And an ordinary one, of course.
    let answer = knock(addr, &[], &encoded(&peer_hello("open-pad"))).await;
    assert!(welcomed(&answer), "{answer:?}");
}

// ------------------------------------------------- the folder's copy

/// The next frame on the store channel: what it says, or the bytes it carries.
async fn next_store(socket: &mut Socket) -> Result<ajar_proto::Store, Vec<u8>> {
    let wait = std::time::Duration::from_secs(10);
    loop {
        match tokio::time::timeout(wait, socket.next()).await {
            Ok(Some(Ok(Message::Binary(bytes)))) => {
                let frame = Frame::decode(&bytes).unwrap();
                if frame.channel != Channel::Store {
                    continue;
                }
                if frame.stream_id == ajar_proto::SNAPSHOT_STREAM {
                    return Err(frame.payload);
                }
                return Ok(frame.parse_json().unwrap());
            }
            Ok(Some(Ok(_))) => continue,
            other => panic!("no store frame: {other:?}"),
        }
    }
}

#[tokio::test]
async fn a_folder_s_copy_is_taken_whole_or_a_piece_at_a_time_each_acknowledged() {
    use ajar_proto::{Store, SNAPSHOT_STREAM};
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let hello = |role: Role, key: Option<&str>| Control::Hello {
        session: "quiet-ember-4417".into(),
        role,
        locked: false,
        protocol: ajar_proto::PROTOCOL_VERSION,
        code: None,
        host_key: key.map(str::to_string),
        resume: None,
        admitted: Vec::new(),
    };
    let mut host = open(addr, &[]).await;
    say(
        &mut host,
        &encoded(&hello(Role::Host, Some(&"a".repeat(64)))),
    )
    .await;
    assert!(welcomed(&next_control(&mut host).await.unwrap()));
    let mut guest = open(addr, &[]).await;
    say(&mut guest, &encoded(&hello(Role::Guest, None))).await;
    assert!(welcomed(&next_control(&mut guest).await.unwrap()));

    let store = |message: &Store| {
        Frame::json(Channel::Store, TARGET_ALL, message)
            .unwrap()
            .encode()
    };
    let piece = |bytes: &[u8]| {
        Frame::stream(Channel::Store, SNAPSHOT_STREAM, TARGET_ALL, bytes.to_vec()).encode()
    };
    // What a guest is given when it asks: how much, and the bytes — or
    // nothing, when none is kept.
    async fn fetched(guest: &mut Socket, ask: &[u8]) -> (u64, Vec<u8>) {
        say(guest, ask).await;
        match next_store(guest).await {
            Ok(Store::Snapshot { bytes, .. }) => (bytes, next_store(guest).await.unwrap_err()),
            Ok(Store::Empty) => (0, Vec::new()),
            other => panic!("neither a copy nor none: {other:?}"),
        }
    }
    let ask = store(&Store::Fetch);

    // An agent from before pieces: offered without them, accepted without
    // them, sent whole.
    let whole: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
    say(
        &mut host,
        &store(&Store::Offer {
            bytes: whole.len() as u64,
            files: 3,
            parts: false,
        }),
    )
    .await;
    assert!(matches!(
        next_store(&mut host).await,
        Ok(Store::Accepted { parts: false })
    ));
    say(&mut host, &piece(&whole)).await;
    // The guest's ask is answered once the blob before it has been taken.
    let mut got = fetched(&mut guest, &ask).await;
    for _ in 0..50 {
        if got.1 == whole {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        got = fetched(&mut guest, &ask).await;
    }
    assert_eq!(
        (got.0, got.1 == whole),
        (whole.len() as u64, true),
        "the whole copy, as sent"
    );

    // One that offers pieces: told to send them, each acknowledged with how
    // much has arrived, and kept once all of it has.
    let next: Vec<u8> = (0..150_000u32).map(|i| (i % 241) as u8).collect();
    say(
        &mut host,
        &store(&Store::Offer {
            bytes: next.len() as u64,
            files: 4,
            parts: true,
        }),
    )
    .await;
    assert!(matches!(
        next_store(&mut host).await,
        Ok(Store::Accepted { parts: true })
    ));
    let mut sent = 0;
    for part in next.chunks(64 * 1024) {
        // Until the last piece is in, the copy a guest gets is the one before.
        assert!(
            fetched(&mut guest, &ask).await.1 == whole,
            "a copy part way in was handed out"
        );
        say(&mut host, &piece(part)).await;
        sent += part.len() as u64;
        match next_store(&mut host).await {
            Ok(Store::Got { received }) => assert_eq!(received, sent),
            other => panic!("a piece was not acknowledged: {other:?}"),
        }
    }
    let got = fetched(&mut guest, &ask).await;
    assert_eq!(
        (got.0, got.1 == next),
        (next.len() as u64, true),
        "the copy, put together"
    );

    // Pieces past what was offered are not a copy: dropped, and the last kept.
    say(
        &mut host,
        &store(&Store::Offer {
            bytes: 10,
            files: 1,
            parts: true,
        }),
    )
    .await;
    assert!(matches!(
        next_store(&mut host).await,
        Ok(Store::Accepted { parts: true })
    ));
    say(&mut host, &piece(&[7; 64])).await;
    say(
        &mut host,
        &store(&Store::Offer {
            bytes: 1,
            files: 1,
            parts: false,
        }),
    )
    .await;
    // The next thing said is the answer to that offer: the overrun got none.
    assert!(matches!(
        next_store(&mut host).await,
        Ok(Store::Accepted { parts: false })
    ));
    assert!(fetched(&mut guest, &ask).await.1 == next);
}

// ------------------------------------------------------------------ links

#[tokio::test]
async fn a_link_is_for_viewing_or_editing_and_nothing_else() {
    // Asked for an owner link, or a link to nothing, the API minted a view
    // link and said it had made what was asked.
    let relay = Relay::new("");
    let (owner, cookie) = relay.signed_in("1");
    let pad = relay.owned_pad(owner, View::Code, Edit::Code);
    let before = relay
        .state
        .accounts
        .pad_of(owner, &pad.name)
        .unwrap()
        .links
        .len();
    let links = format!("/api/my/pads/{}/links", pad.name);
    let ask = |role: &str, replace: bool| {
        request(
            "POST",
            &links,
            &[
                ("cookie", &cookie),
                ("x-ajar", "1"),
                ("content-type", "application/json"),
            ],
            Body::from(serde_json::json!({ "role": role, "replace": replace }).to_string()),
        )
    };
    for role in ["owner", "none"] {
        for replace in [false, true] {
            let answer = relay.call(ask(role, replace)).await;
            assert_eq!(
                answer.status,
                StatusCode::BAD_REQUEST,
                "{role} (replace: {replace}): {}",
                answer.body
            );
        }
    }
    assert_eq!(
        relay
            .state
            .accounts
            .pad_of(owner, &pad.name)
            .unwrap()
            .links
            .len(),
        before,
        "a link was made, or one revoked, all the same"
    );
    for role in ["viewer", "editor"] {
        let answer = relay.call(ask(role, false)).await;
        assert_eq!(
            answer.status,
            StatusCode::CREATED,
            "{role}: {}",
            answer.body
        );
        assert_eq!(answer.json()["role"], role);
    }
}

// ------------------------------------------------------- what a write holds

#[tokio::test]
async fn a_write_refused_for_one_file_says_which() {
    let relay = Relay::new("");
    for (writes, named) in [
        (
            serde_json::json!([{ "path": "ok.txt", "content": "x" }, { "path": "a\tb.txt", "content": "x" }]),
            r#""a\tb.txt""#,
        ),
        (
            serde_json::json!([{ "path": "logo.png", "content": "not base64!", "encoding": "base64" }]),
            r#""logo.png""#,
        ),
        (
            serde_json::json!([{ "path": ".ajar/site/sitecustomize.py", "content": "import os" }]),
            r#"".ajar/site/sitecustomize.py""#,
        ),
    ] {
        let answer = relay.call(write("p", &[], writes)).await;
        assert_eq!(answer.status, StatusCode::BAD_REQUEST, "{}", answer.body);
        assert!(
            answer.body.contains(named),
            "{named} is not named: {}",
            answer.body
        );
    }
    assert!(
        relay.state.pads.get("p").unwrap().is_none(),
        "part of a refused write was stored"
    );
}

// ------------------------------------ B04: a body that stops holds up nobody

/// A body that sends `sent` and then nothing, for ever: a client that
/// stopped part-way through an upload.
fn stalled(sent: &str) -> Body {
    let sent = axum::body::Bytes::from(sent.to_string());
    Body::from_stream(
        futures_util::stream::once(async move { Ok::<_, std::io::Error>(sent) })
            .chain(futures_util::stream::pending()),
    )
}

/// `request` through the router in a task of its own, as from [`CALLER`]:
/// the status it is answered with, whenever that is.
fn send(relay: &Relay, mut request: Request<Body>) -> tokio::task::JoinHandle<StatusCode> {
    request.extensions_mut().insert(ConnectInfo(CALLER));
    let router = crate::router(relay.state.clone(), None);
    tokio::spawn(async move { router.oneshot(request).await.unwrap().status() })
}

#[tokio::test]
async fn uploads_that_stop_part_way_hold_up_no_save() {
    // Audit B04: a write took one of the two write permits before reading
    // its body, and held it while the body arrived. Two uploads that sent
    // their headers and part of a body held both, for as long as they liked,
    // and every save behind them waited.
    let mut relay = Relay::new("");
    // Long enough apart that a save's own time on a busy CI runner, with its
    // fsync, is not mistaken for waiting: at 800 ms for the uploads and 500
    // for the save, the save ran out on 21 October with nothing held up.
    relay.state.body_idle = std::time::Duration::from_secs(3);
    let json = ("content-type", "application/json");
    let stopped: Vec<_> = (0..crate::LARGEST_WRITES_AT_ONCE + 2)
        .map(|i| {
            send(
                &relay,
                request(
                    "PUT",
                    &format!("/api/pad/upload-{i}"),
                    &[json, ("content-length", "1000000")],
                    stalled(r#"{"writes":[{"path":"big.txt","content":"xxxx"#),
                ),
            )
        })
        .collect();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(stopped.iter().all(|upload| !upload.is_finished()));

    // Answered while they are still stuck, well inside the time they have.
    let saved = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        relay.call(write(
            "p",
            &[],
            serde_json::json!([{ "path": "a.txt", "content": "hello" }]),
        )),
    )
    .await
    .expect("a save waited behind uploads that had stopped");
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);

    // They are told, and let go of everything they held.
    for upload in stopped {
        let status = tokio::time::timeout(std::time::Duration::from_secs(10), upload)
            .await
            .expect("an upload that stopped was never cut off")
            .unwrap();
        assert_eq!(status, StatusCode::REQUEST_TIMEOUT);
    }
    assert_eq!(
        relay.state.receiving.available_permits(),
        crate::PAD_BODY_BUDGET
    );
    assert_eq!(
        relay.state.writing.available_permits(),
        crate::WRITE_PERMITS
    );
    assert!(relay.state.pads.get("upload-0").unwrap().is_none());

    // A kept run is read the same way.
    let run = send(
        &relay,
        request(
            "PUT",
            "/api/pad/p/run",
            &[json, ("content-length", "5000")],
            stalled(r#"{"path":"a.txt","command":"cat a.txt","exit":0,"output":"hel"#),
        ),
    );
    let status = tokio::time::timeout(std::time::Duration::from_secs(10), run)
        .await
        .expect("a kept run that stopped was never cut off")
        .unwrap();
    assert_eq!(status, StatusCode::REQUEST_TIMEOUT);

    // And a body that says it is too big is refused before any of it is
    // read, not waited for.
    let declared = (crate::MAX_PAD_HTTP_BODY + 1).to_string();
    let huge = send(
        &relay,
        request(
            "PUT",
            "/api/pad/p",
            &[json, ("content-length", &declared)],
            stalled("{"),
        ),
    );
    let status = tokio::time::timeout(std::time::Duration::from_millis(500), huge)
        .await
        .expect("a body declared too big was read anyway")
        .unwrap();
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn a_write_body_is_still_refused_as_json_was() {
    // Read by hand now rather than by axum's `Json`, so what it said about
    // a body that is not JSON, or not ours, is checked here.
    let relay = Relay::new("");
    let plain = relay
        .call(request(
            "PUT",
            "/api/pad/p",
            &[("content-type", "text/plain")],
            Body::from(r#"{"writes":[]}"#),
        ))
        .await;
    assert_eq!(plain.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    let json = ("content-type", "application/json; charset=utf-8");
    for (body, status) in [
        ("{not json", StatusCode::BAD_REQUEST),
        (r#"{"writes":"no"}"#, StatusCode::UNPROCESSABLE_ENTITY),
        (
            r#"{"writes":[{"path":"a.txt","content":"x"}]}"#,
            StatusCode::OK,
        ),
    ] {
        let answer = relay
            .call(request("PUT", "/api/pad/p", &[json], Body::from(body)))
            .await;
        assert_eq!(answer.status, status, "{body}: {}", answer.body);
    }
    // Arriving in many pieces is the same body.
    let pieces = futures_util::stream::iter(
        [
            r#"{"writes":[{"pa"#,
            r#"th":"b.txt","con"#,
            r#"tent":"y"}]}"#,
        ]
        .map(|p| Ok::<_, std::io::Error>(axum::body::Bytes::from(p))),
    );
    let answer = relay
        .call(request(
            "PUT",
            "/api/pad/p",
            &[json],
            Body::from_stream(pieces),
        ))
        .await;
    assert_eq!(answer.status, StatusCode::OK, "{}", answer.body);
    assert_eq!(
        relay.state.pads.get("p").unwrap().unwrap().files["b.txt"].content,
        "y"
    );
}

// --------------------------------- B10: how much one request may ask for

#[tokio::test]
async fn a_save_of_more_changes_than_one_may_make_is_refused() {
    // Audit B10: nothing bounded how many changes one request made but its
    // 33 MiB body, and each was compared with every one after it while the
    // write held a permit: 8,000 deletions of files that did not exist took
    // one and a half seconds, and these 200,000 would have taken a quarter
    // of an hour.
    let relay = Relay::new("");
    let deletions = |n: usize| {
        serde_json::Value::Array(
            (0..n)
                .map(|i| serde_json::json!({ "path": format!("gone/{i}.txt") }))
                .collect(),
        )
    };
    let answer = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        relay.call(write("p", &[], deletions(200_000))),
    )
    .await
    .expect("200,000 changes in one request were worked through");
    assert_eq!(
        answer.status,
        StatusCode::PAYLOAD_TOO_LARGE,
        "{}",
        answer.body
    );
    assert!(
        answer
            .body
            .contains(&crate::pad::Limits::default().writes().to_string()),
        "{}",
        answer.body
    );
    // The most one may make is taken.
    let most = relay
        .call(write(
            "p",
            &[],
            deletions(crate::pad::Limits::default().writes()),
        ))
        .await;
    assert_eq!(most.status, StatusCode::OK, "{}", most.body);

    // So many edits to one file, or to a request's files together.
    let edits = |n: usize| {
        serde_json::Value::Array(
            (0..n)
                .map(|i| serde_json::json!({ "at": i, "remove": 0, "insert": "" }))
                .collect(),
        )
    };
    let base = "0".repeat(64);
    let one = relay
        .call(write(
            "p",
            &[],
            serde_json::json!([{
                "path": "a.txt", "content": null, "base": base,
                "edits": edits(crate::pad::MAX_EDITS + 1),
            }]),
        ))
        .await;
    assert_eq!(one.status, StatusCode::PAYLOAD_TOO_LARGE, "{}", one.body);
    assert!(one.body.contains("edits"), "{}", one.body);
    let files = serde_json::Value::Array(
        (0..crate::pad::MAX_EDITS_PER_REQUEST / crate::pad::MAX_EDITS + 1)
            .map(|f| {
                serde_json::json!({
                    "path": format!("f{f}.txt"), "content": null, "base": base,
                    "edits": edits(crate::pad::MAX_EDITS),
                })
            })
            .collect(),
    );
    let all = relay.call(write("p", &[], files)).await;
    assert_eq!(all.status, StatusCode::PAYLOAD_TOO_LARGE, "{}", all.body);
}

// ------------------------------- B09: what the store's ceiling counts

#[tokio::test]
async fn a_full_store_keeps_no_more_output() {
    // Audit B09, nearly as its probe ran it: a store of 1 KiB, a pad with an
    // empty file in it — it was one with none, which a write no longer makes
    // — and 32 KiB of output kept with a 204 all the same.
    let relay = Relay::with_ceiling("", 1024);
    let made = relay
        .call(write(
            "p",
            &[],
            serde_json::json!([{"path": "a.py", "content": ""}]),
        ))
        .await;
    let empty = relay.state.pads.used();
    assert_eq!(made.status, StatusCode::OK, "{}", made.body);
    let keep = |output: String| {
        request(
            "PUT",
            "/api/pad/p/run",
            &[("content-type", "application/json")],
            Body::from(
                serde_json::json!({
                    "path": "a.py", "command": "python a.py", "exit": 0, "output": output,
                })
                .to_string(),
            ),
        )
    };
    let big = relay.call(keep("x".repeat(crate::pad::LAST_RUN_MAX))).await;
    assert_eq!(big.status, StatusCode::INSUFFICIENT_STORAGE, "{}", big.body);
    assert_eq!(
        relay.call(get("/api/pad/p/run", &[])).await.status,
        StatusCode::NO_CONTENT
    );
    // What fits is kept, and counted.
    let small = relay.call(keep("ok\n".into())).await;
    assert_eq!(small.status, StatusCode::NO_CONTENT, "{}", small.body);
    assert_eq!(relay.state.pads.used(), empty + (3 + 4 + 11) as u64);
}

// ------------------------------------ a read from a page that has the pad

#[tokio::test]
async fn a_page_that_has_the_pad_is_told_so_rather_than_sent_it_again() {
    // Every welcome to a room, and everybody joining or leaving it, made each
    // page read the whole pad again: 9 MB a time for a 78 MB pad.
    let relay = Relay::new("");
    let seq = relay
        .state
        .pads
        .write("p", &[put("a.txt", "hello")])
        .unwrap();
    let at = |n: u64| n.to_string();

    let same = relay
        .call(get("/api/pad/p", &[("x-pad-seq", &at(seq))]))
        .await;
    assert_eq!(same.status, StatusCode::OK, "{}", same.body);
    let body = same.json();
    assert_eq!(body["unchanged"], true, "{body}");
    assert_eq!(body["seq"], seq);
    assert_eq!(body["files"], serde_json::json!({}));
    assert_eq!(
        body["access"]["role"], "editor",
        "who it is is said all the same"
    );

    // Behind, or opening it, or saying nothing: the whole pad, as before.
    for headers in [
        vec![("x-pad-seq", at(seq - 1))],
        vec![("x-pad-seq", at(seq)), ("x-pad-open", "1".into())],
        vec![("x-pad-seq", "not a number".into())],
        vec![],
    ] {
        let headers: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let whole = relay.call(get("/api/pad/p", &headers)).await.json();
        assert_eq!(whole["files"]["a.txt"]["content"], "hello", "{headers:?}");
        assert!(whole.get("unchanged").is_none(), "{headers:?}");
    }
    let none = relay
        .call(get("/api/pad/nobody-here", &[("x-pad-seq", "5")]))
        .await
        .json();
    assert_eq!(none["exists"], false);

    // And a pad that is not the reader's to see says so, sequence or not.
    let (owner, _) = relay.signed_in("1");
    let private = relay.owned_pad(owner, View::Owner, Edit::Owner);
    let refused = relay
        .call(get(
            &format!("/api/pad/{}", private.name),
            &[("x-pad-seq", "999999")],
        ))
        .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_page_that_has_the_pad_whole_at_a_sequence_is_sent_only_what_changed_since() {
    // After every save the rest of the room read the pad again, and was sent
    // all of it for the one file saved (docs/dev/scaling.md, item 1).
    let relay = Relay::new("");
    let first = relay
        .state
        .pads
        .write("p", &[put("a.txt", "one"), put("b.txt", "two")])
        .unwrap();
    let opened = relay
        .call(get("/api/pad/p", &[("x-pad-open", "1")]))
        .await
        .json();
    let had = format!("{first}.{}", opened["created_ms"]);
    let now = relay
        .state
        .pads
        .write("p", &[put("b.txt", "two, again")])
        .unwrap();

    let since = relay
        .call(get(
            "/api/pad/p",
            &[("x-pad-seq", &first.to_string()), ("x-pad-since", &had)],
        ))
        .await;
    assert_eq!(since.status, StatusCode::OK, "{}", since.body);
    let body = since.json();
    assert_eq!(body["seq"], now);
    assert_eq!(body["since"], first);
    assert_eq!(body["kept"], serde_json::json!(["a.txt"]));
    assert_eq!(body["files"]["b.txt"]["content"], "two, again");
    assert!(body["files"].get("a.txt").is_none(), "{body}");
    assert_eq!(body["access"]["role"], "editor");

    // Unchanged is still unchanged; opening it, or a since that is not one,
    // is the pad whole.
    let same = relay
        .call(get(
            "/api/pad/p",
            &[("x-pad-seq", &now.to_string()), ("x-pad-since", &had)],
        ))
        .await
        .json();
    assert_eq!(same["unchanged"], true);
    for headers in [
        vec![("x-pad-since", had.as_str()), ("x-pad-open", "1")],
        vec![("x-pad-since", "not.one")],
        vec![("x-pad-since", "1")],
    ] {
        let whole = relay.call(get("/api/pad/p", &headers)).await.json();
        assert_eq!(whole["files"]["a.txt"]["content"], "one", "{headers:?}");
        assert!(whole.get("kept").is_none(), "{headers:?}");
    }
}

#[tokio::test]
async fn what_a_check_does_is_not_counted_as_use() {
    // The live checks open pads and run programs on production as anybody
    // does, and until 16 November their visits were much of what /admin's
    // usage counts showed (usage::is_check).
    let relay = Relay::new("");
    relay.state.pads.write("p", &[put("a.txt", "x")]).unwrap();
    let total = |pick: fn(&crate::usage::UsageStats) -> &Vec<crate::accounts::Day>| {
        let stats = relay.state.usage.stats(2, crate::usage::now()).unwrap();
        pick(&stats).iter().map(|d| d.n).sum::<i64>()
    };
    let run = |headers: &[(&str, &str)]| {
        let mut all = vec![("content-type", "application/json")];
        all.extend_from_slice(headers);
        request(
            "POST",
            "/api/usage/run",
            &all,
            Body::from(r#"{"language":"python","via":"run"}"#),
        )
    };
    for mark in [("cookie", "ajar_check=1"), ("x-ajar-check", "1")] {
        let opened = relay
            .call(get("/api/pad/p", &[("x-pad-open", "1"), mark]))
            .await;
        assert_eq!(opened.status, StatusCode::OK, "{mark:?}");
        assert_eq!(
            relay.call(run(&[mark])).await.status,
            StatusCode::NO_CONTENT
        );
    }
    // Counted off the request's way: wait for an unmarked one to land, then
    // every count is that one alone.
    relay.call(get("/api/pad/p", &[("x-pad-open", "1")])).await;
    relay.call(run(&[])).await;
    for _ in 0..100 {
        if total(|s| &s.opens) == 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(total(|s| &s.opens), 1, "only the unmarked open is counted");
    assert_eq!(total(|s| &s.runs), 1, "only the unmarked run is counted");
}

#[tokio::test]
async fn a_check_s_socket_is_in_the_room_and_not_among_the_people_online() {
    // Marked by the cookie a check's browser sends with its room's socket as
    // with everything else (usage::is_check, ws::Gate::counted).
    let relay = Relay::new("");
    let addr = relay.serve().await;
    let hello = encoded(&peer_hello("p"));
    let mut check = open(addr, &[("cookie", "ajar_check=1")]).await;
    say(&mut check, &hello).await;
    assert!(matches!(
        next_control(&mut check).await,
        Some(Control::Welcome { .. })
    ));
    let mut person = open(addr, &[]).await;
    say(&mut person, &hello).await;
    assert!(matches!(
        next_control(&mut person).await,
        Some(Control::Welcome { .. })
    ));
    let census = relay.state.registry.census();
    assert_eq!((census.pad_rooms, census.pad_people), (1, 1), "{census:?}");
}

#[tokio::test]
async fn the_limits_are_told_as_the_store_holds_pads_to_them() {
    let relay = Relay::with_ceiling("", 3 * 1024 * 1024 * 1024);
    let answer = relay.call(get("/api/limits", &[])).await;
    assert_eq!(answer.status, StatusCode::OK);
    let limits = answer.json();
    assert_eq!(limits["pad"]["bytes"], crate::pad::MAX_BYTES as u64);
    assert_eq!(limits["pad"]["files"], crate::pad::MAX_FILES);
    assert_eq!(limits["pad"]["store_bytes"], 3u64 * 1024 * 1024 * 1024);
    assert_eq!(limits["pad"]["lease"], crate::pad::LEASE.as_secs());
    assert_eq!(
        limits["account"]["pads"],
        crate::accounts::MAX_PADS_PER_ACCOUNT
    );
    assert_eq!(limits["address"]["growth_per_day"], u64::MAX);
}

#[test]
fn a_size_is_read_as_people_write_one() {
    assert_eq!(crate::size("209715200"), Ok(200 * 1024 * 1024));
    assert_eq!(crate::size("200MiB"), Ok(200 * 1024 * 1024));
    assert_eq!(crate::size("200 MiB"), Ok(200 * 1024 * 1024));
    assert_eq!(crate::size("4GiB"), Ok(4 << 30));
    assert_eq!(crate::size("4g"), Ok(4 << 30));
    assert_eq!(crate::size("250MB"), Ok(250_000_000));
    assert_eq!(crate::size("512 KiB"), Ok(512 << 10));
    assert_eq!(crate::size("1_000"), Ok(1000));
    assert!(crate::size("lots").is_err());
    assert!(crate::size("200 parsecs").is_err());
    assert!(crate::size("99999999999GiB").is_err());
}

/// `deploy/limits.env`, which every deploy installs and the unit reads: each
/// name one the relay has, each value one it takes, and together limits that
/// will do. A mistake there would stop the relay starting on the box; here it
/// fails the check before it can be deployed.
#[test]
fn the_deployed_limits_are_ones_the_relay_takes() {
    use clap::{CommandFactory, Parser};
    let command = crate::Args::command();
    let mut argv = vec!["ajar-relay".to_owned()];
    let mut named = 0;
    for line in include_str!("../../../deploy/limits.env").lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (key, value) = line
            .split_once('=')
            .unwrap_or_else(|| panic!("not NAME=value: {line}"));
        let arg = command
            .get_arguments()
            .find(|a| a.get_env().and_then(|e| e.to_str()) == Some(key))
            .unwrap_or_else(|| panic!("the relay reads no {key}"));
        argv.push(format!("--{}={value}", arg.get_long().unwrap()));
        named += 1;
    }
    assert!(named >= 10, "deploy/limits.env names only {named} limits");
    let args = crate::Args::try_parse_from(&argv).unwrap_or_else(|e| panic!("{e}"));
    let limits = crate::pad_limits(&args);
    assert_eq!(limits.free.problem(), None);
    assert_eq!(limits.paid.problem(), None);
    // An account's pad holds no fewer files than nobody's, and no more than
    // a paying account's.
    let owned = crate::owned_pad_limits(&args, &limits);
    assert_eq!(owned.problem(), None);
    assert!(limits.free.files <= owned.files && owned.files <= limits.paid.files);
    // And the paid plan is not the stricter of the two anywhere.
    let accounts = crate::account_limits(&args);
    assert!(limits.paid.bytes >= limits.free.bytes && limits.paid.files >= limits.free.files);
    assert!(
        limits.paid.versions >= limits.free.versions
            && limits.paid.history_bytes >= limits.free.history_bytes
    );
    assert!(limits.paid.version_age >= limits.free.version_age);
    assert!(args.paid_growth_per_address >= args.free_growth_per_address);
    assert!(accounts.paid.pads >= accounts.free.pads && accounts.paid.bytes >= accounts.free.bytes);
    assert!(accounts.paid.named >= accounts.free.named);
}

#[tokio::test]
async fn a_read_s_small_pieces_go_out_together_and_a_big_one_as_it_is() {
    use futures_util::StreamExt;
    let piece = |n: usize| Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![b'x'; n]));
    let pieces =
        futures_util::stream::iter(vec![piece(3), piece(4), piece(100), piece(20), piece(2)])
            .boxed();
    let sizes: Vec<usize> = crate::coalesced(pieces, 8)
        .map(|c| c.unwrap().len())
        .collect()
        .await;
    // 3 + 4 wait for the 100 they then go with; 20 alone is enough; 2 is what is left.
    assert_eq!(sizes, vec![107, 20, 2]);
    let whole: usize = sizes.iter().sum();
    assert_eq!(whole, 129, "nothing is lost or added");
}

#[tokio::test]
async fn a_free_account_s_pad_holds_more_files_than_a_pad_nobody_owns() {
    let free = crate::pad::Limits {
        files: 2,
        ..Default::default()
    };
    let relay = Relay::with_tiers(
        "",
        crate::plan::Tiered {
            free,
            paid: crate::pad::Limits {
                files: 6,
                ..Default::default()
            },
        },
        crate::pad::Limits { files: 4, ..free },
        "",
    );
    let (me, cookie) = relay.signed_in("1");
    let mine = relay.owned_pad(me, View::Link, Edit::Code);
    let three: Vec<_> = (0..3)
        .map(|i| serde_json::json!({ "path": format!("f{i}.txt"), "content": "x" }))
        .collect();
    let three = serde_json::Value::Array(three);
    let open = relay.call(write("nobodys", &[], three.clone())).await;
    assert_eq!(open.status, StatusCode::PAYLOAD_TOO_LARGE, "{}", open.body);
    assert!(open.body.contains("at most 2 files"), "{}", open.body);
    let taken = relay
        .call(write(&mine.name, &[("cookie", &cookie)], three))
        .await;
    assert_eq!(taken.status, StatusCode::OK, "{}", taken.body);
    let more = serde_json::json!([{ "path": "f3.txt", "content": "x" }, { "path": "f4.txt", "content": "x" }]);
    let refused = relay
        .call(write(&mine.name, &[("cookie", &cookie)], more))
        .await;
    assert!(refused.body.contains("at most 4 files"), "{}", refused.body);

    // And each is told its own: a pad by name, a new one by who asks.
    let files = |v: serde_json::Value| v["pad"]["files"].clone();
    let anyone = relay.call(get("/api/limits", &[])).await.json();
    assert_eq!(files(anyone.clone()), 2);
    assert_eq!(anyone["plans"]["free"]["pad"]["files"], 2);
    assert_eq!(anyone["plans"]["free"]["own_pad"]["files"], 4);
    assert_eq!(anyone["plans"]["paid"]["own_pad"]["files"], 6);
    let signed_in = relay.call(get("/api/limits", &[("cookie", &cookie)])).await;
    assert_eq!(
        files(signed_in.json()),
        4,
        "a pad they would make is theirs"
    );
    let by_name = relay
        .call(get(&format!("/api/limits?pad={}", mine.name), &[]))
        .await
        .json();
    assert_eq!(
        files(by_name.clone()),
        4,
        "whoever asks, the pad is an account's"
    );
    assert_eq!(by_name["pad_plan"], "free");
    let nobodys = relay.call(get("/api/limits?pad=nobodys", &[])).await;
    assert_eq!(files(nobodys.json()), 2);
}

#[tokio::test]
async fn a_pad_is_held_to_its_owner_s_plan_and_says_which() {
    let small = crate::pad::Limits {
        bytes: 1024,
        ..Default::default()
    };
    let roomy = crate::pad::Limits {
        bytes: 4096,
        ..Default::default()
    };
    let relay = Relay::with_plans(
        "",
        crate::plan::Tiered {
            free: small,
            paid: roomy,
        },
        "github:2",
    );
    let (free, free_cookie) = relay.signed_in("1");
    let (paid, paid_cookie) = relay.signed_in("2");
    let theirs = relay.owned_pad(free, View::Link, Edit::Code);
    let ours = relay.owned_pad(paid, View::Link, Edit::Code);
    let two_kb = serde_json::json!([{ "path": "big.txt", "content": "x".repeat(2048) }]);
    let refused = relay
        .call(write(
            &theirs.name,
            &[("cookie", &free_cookie)],
            two_kb.clone(),
        ))
        .await;
    assert_eq!(
        refused.status,
        StatusCode::PAYLOAD_TOO_LARGE,
        "{}",
        refused.body
    );
    let taken = relay
        .call(write(&ours.name, &[("cookie", &paid_cookie)], two_kb))
        .await;
    assert_eq!(taken.status, StatusCode::OK, "{}", taken.body);

    // What each is told: its own plan, and a pad's.
    let anyone = relay.call(get("/api/limits", &[])).await.json();
    assert_eq!(anyone["plan"], "free");
    assert_eq!(anyone["pad"]["bytes"], 1024);
    assert_eq!(anyone["plans"]["paid"]["pad"]["bytes"], 4096);
    let payer = relay
        .call(get("/api/limits", &[("cookie", &paid_cookie)]))
        .await
        .json();
    assert_eq!(payer["plan"], "paid");
    assert_eq!(payer["pad"]["bytes"], 4096);
    let a_paid_pad = relay
        .call(get(
            &format!("/api/limits?pad={}", ours.name),
            &[("cookie", &paid_cookie)],
        ))
        .await
        .json();
    assert_eq!(a_paid_pad["pad_plan"], "paid");
    assert_eq!(a_paid_pad["pad"]["bytes"], 4096);
    let me = relay
        .call(get("/api/me", &[("cookie", &paid_cookie)]))
        .await
        .json();
    assert_eq!(me["plan"], "paid");
}

/// A stand-in for Razorpay's API: the links it was asked for, and what it
/// says of each when asked again.
#[derive(Default)]
struct FakeRazorpay {
    /// Each request to make a link: its `Authorization` and its body.
    asked: Vec<(String, serde_json::Value)>,
    /// What it says of each link: status, the payment that paid it, and how much.
    links: std::collections::HashMap<String, (String, Option<String>, u64)>,
}

type Fake = Arc<parking_lot::Mutex<FakeRazorpay>>;

async fn fake_razorpay() -> (String, Fake) {
    use axum::extract::{Path, State};
    use axum::routing::{get, post};
    let fake: Fake = Default::default();
    let app = axum::Router::new()
        .route(
            "/v1/payment_links",
            post(
                |State(fake): State<Fake>, headers: HeaderMap, body: axum::body::Bytes| async move {
                    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    let mut fake = fake.lock();
                    let id = format!("plink_{}", fake.asked.len() + 1);
                    let auth = headers[header::AUTHORIZATION].to_str().unwrap().to_string();
                    fake.asked.push((auth, body));
                    fake.links.insert(id.clone(), ("created".into(), None, 0));
                    axum::Json(serde_json::json!({
                        "id": id,
                        "short_url": format!("https://rzp.io/i/{id}"),
                        "status": "created",
                    }))
                },
            ),
        )
        .route(
            "/v1/payment_links/{id}",
            get(|State(fake): State<Fake>, Path(id): Path<String>| async move {
                let (status, paid_by, amount_paid) = fake.lock().links[&id].clone();
                axum::Json(serde_json::json!({
                    "id": id,
                    "status": status,
                    "amount_paid": amount_paid,
                    "payments": paid_by.map(|p| vec![serde_json::json!({
                        "payment_id": p, "status": "captured", "amount": amount_paid, "method": "upi",
                    })]),
                }))
            }),
        )
        .with_state(fake.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), fake)
}

fn hook(body: &serde_json::Value, secret: &str) -> Request<Body> {
    let bytes = serde_json::to_vec(body).unwrap();
    let sig: String = crate::billing::hmac_sha256(secret.as_bytes(), &bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    request(
        "POST",
        "/api/billing/webhook",
        &[
            ("content-type", "application/json"),
            ("x-razorpay-signature", &sig),
        ],
        Body::from(bytes),
    )
}

fn link_event(
    event: &str,
    link: &str,
    reference: &str,
    paid_by: &str,
    paid: u64,
) -> serde_json::Value {
    serde_json::json!({
        "entity": "event",
        "event": event,
        "payload": {
            "payment_link": { "entity": {
                "id": link, "reference_id": reference, "status": event.rsplit('.').next(),
                "amount": 9900, "amount_paid": paid, "currency": "INR",
            } },
            "payment": { "entity": {
                "id": paid_by, "amount": paid, "currency": "INR", "status": "captured", "method": "upi",
            } },
        },
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_paid_plan_is_bought_with_one_payment_heard_of_whichever_way_first() {
    const ORIGIN: &str = "https://pad.example";
    let (api, fake) = fake_razorpay().await;
    let razorpay =
        || crate::billing::Razorpay::new("rzp_test_key", "key-secret", Some("hook-secret"), &api);
    let relay = Relay::new(ORIGIN).with_razorpay(razorpay());
    let (ana, cookie) = relay.signed_in("1");
    let theirs = [("cookie", cookie.as_str()), ("origin", ORIGIN)];
    let begin = || {
        request(
            "POST",
            "/api/billing/checkout",
            &[("cookie", &cookie), ("origin", ORIGIN), ("x-ajar", "1")],
            Body::empty(),
        )
    };
    let days = |n: i64| n * 24 * 60 * 60;

    // Anyone sees the price; only someone signed in can pay.
    let anyone = relay.call(get("/api/billing", &[])).await.json();
    assert_eq!(anyone["available"], true);
    assert_eq!(anyone["test"], true);
    assert_eq!(anyone["price"]["amount"], 9900);
    assert_eq!(anyone["price"]["currency"], "INR");
    assert_eq!(anyone["price"]["days"], 30);
    assert_eq!(anyone["signed_in"], false);
    let stranger = relay
        .call(request(
            "POST",
            "/api/billing/checkout",
            &[("x-ajar", "1")],
            Body::empty(),
        ))
        .await;
    assert_eq!(stranger.status, StatusCode::UNAUTHORIZED);
    let forged = relay
        .call(request(
            "POST",
            "/api/billing/checkout",
            &theirs,
            Body::empty(),
        ))
        .await;
    assert_eq!(
        forged.status,
        StatusCode::FORBIDDEN,
        "a cross-site form cannot begin one"
    );

    // Begun: a UPI-only link for ₹99, which comes back here.
    let begun = relay.call(begin()).await;
    assert_eq!(begun.status, StatusCode::CREATED, "{}", begun.body);
    let begun = begun.json();
    let reference = begun["reference"].as_str().unwrap().to_string();
    assert_eq!(begun["url"], "https://rzp.io/i/plink_1");
    {
        let fake = fake.lock();
        let (auth, body) = &fake.asked[0];
        use base64::Engine;
        assert_eq!(
            auth,
            &format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode("rzp_test_key:key-secret")
            )
        );
        assert_eq!(body["amount"], 9900);
        assert_eq!(body["currency"], "INR");
        assert_eq!(body["accept_partial"], false);
        assert_eq!(body["reference_id"], reference.as_str());
        assert_eq!(body["callback_url"], format!("{ORIGIN}/api/billing/return"));
        assert_eq!(body["callback_method"], "get");
        assert_eq!(body["options"]["checkout"]["method"]["upi"], "1");
        // Nothing of whose it is: whoever has the link's address sees its
        // page, and Razorpay's shows a customer there.
        assert!(body.get("customer").is_none(), "{body}");
        assert_eq!(body["notes"], serde_json::json!({ "reference": reference }));
        for other in ["card", "netbanking", "wallet"] {
            assert_eq!(body["options"]["checkout"]["method"][other], "0", "{other}");
        }
        let left = body["expire_by"].as_i64().unwrap() - crate::accounts::now();
        assert!((15 * 60..=31 * 60).contains(&left), "open for {left} s");
        assert_eq!(body["notify"]["sms"], false);
        assert_eq!(body["notify"]["email"], false);
    }
    // Pressed again, or come back to: the same payment, not a second link.
    let again = relay.call(begin()).await;
    assert_eq!(again.status, StatusCode::OK);
    assert_eq!(again.json()["reference"], reference.as_str());
    assert_eq!(fake.lock().asked.len(), 1);
    let mine = relay.call(get("/api/billing", &theirs)).await.json();
    assert_eq!(mine["plan"], "free");
    assert_eq!(mine["payments"][0]["status"], "created");
    assert_eq!(mine["payments"][0]["url"], "https://rzp.io/i/plink_1");

    // Back from Razorpay's page with a signature that does not hold: sent on
    // to the page, and nothing credited.
    let rz = razorpay();
    let back = |link: &str, reference: &str, paid_by: &str, sig: &str| {
        get(
            &format!(
                "/api/billing/return?razorpay_payment_id={paid_by}&razorpay_payment_link_id={link}\
                 &razorpay_payment_link_reference_id={reference}&razorpay_payment_link_status=paid\
                 &razorpay_signature={sig}"
            ),
            &[],
        )
    };
    let wrong = relay
        .call(back("plink_1", &reference, "pay_1", &"0".repeat(64)))
        .await;
    assert_eq!(wrong.status, StatusCode::SEE_OTHER);
    assert_eq!(
        wrong.headers[header::LOCATION],
        format!("/pricing?payment={reference}")
    );
    assert_eq!(relay.state.accounts.plan_of(ana), crate::plan::Plan::Free);
    // Another link's signature, on this reference, credits nothing either.
    let elsewhere = rz.sign_callback("plink_9", &reference, "paid", "pay_1");
    relay
        .call(back("plink_9", &reference, "pay_1", &elsewhere))
        .await;
    assert_eq!(relay.state.accounts.plan_of(ana), crate::plan::Plan::Free);

    // Razorpay's own: the paid plan, for thirty days, at once.
    let sig = rz.sign_callback("plink_1", &reference, "paid", "pay_1");
    let came = relay.call(back("plink_1", &reference, "pay_1", &sig)).await;
    assert_eq!(came.status, StatusCode::SEE_OTHER);
    let now = crate::accounts::now();
    let me = relay.call(get("/api/me", &theirs)).await.json();
    assert_eq!(me["plan"], "paid");
    let until = me["paid_until"].as_i64().unwrap();
    assert!((now + days(30) - until).abs() < 5, "{until}");
    assert_eq!(
        relay.call(get("/api/limits", &theirs)).await.json()["plan"],
        "paid"
    );
    // Back again — a reload of that address — adds nothing.
    relay.call(back("plink_1", &reference, "pay_1", &sig)).await;
    // The webhook for it, arriving after, adds nothing either.
    let late = relay
        .call(hook(
            &link_event("payment_link.paid", "plink_1", &reference, "pay_1", 9900),
            "hook-secret",
        ))
        .await;
    assert_eq!(late.status, StatusCode::OK);
    assert_eq!(
        relay.call(get("/api/me", &theirs)).await.json()["paid_until"],
        until
    );

    // A second payment, heard of by the webhook alone: thirty days more, on
    // top of what was left.
    let second = relay.call(begin()).await.json();
    let second_ref = second["reference"].as_str().unwrap().to_string();
    assert_ne!(second_ref, reference);
    let unsigned = relay
        .call(hook(
            &link_event("payment_link.paid", "plink_2", &second_ref, "pay_2", 9900),
            "not-the-secret",
        ))
        .await;
    assert_eq!(unsigned.status, StatusCode::BAD_REQUEST);
    let short = relay
        .call(hook(
            &link_event("payment_link.paid", "plink_2", &second_ref, "pay_2", 100),
            "hook-secret",
        ))
        .await;
    assert_eq!(short.status, StatusCode::OK);
    assert_eq!(
        relay.call(get("/api/me", &theirs)).await.json()["paid_until"],
        until,
        "short is not credited"
    );
    let paid = relay
        .call(hook(
            &link_event("payment_link.paid", "plink_2", &second_ref, "pay_2", 9900),
            "hook-secret",
        ))
        .await;
    assert_eq!(paid.status, StatusCode::OK);
    assert_eq!(
        relay.call(get("/api/me", &theirs)).await.json()["paid_until"],
        until + days(30)
    );

    // A third, heard of by neither — the tab closed, no webhook — is found
    // when the page next asks.
    let third = relay.call(begin()).await.json();
    let third_ref = third["reference"].as_str().unwrap().to_string();
    fake.lock().links.insert(
        "plink_3".into(),
        ("paid".into(), Some("pay_3".into()), 9900),
    );
    let status = relay.call(get("/api/billing", &theirs)).await.json();
    assert_eq!(status["paid_until"], until + days(60));
    assert_eq!(status["payments"][0]["reference"], third_ref.as_str());
    assert_eq!(status["payments"][0]["status"], "paid");
    assert_eq!(status["payments"][0]["payment_id"], "pay_3");
    assert_eq!(status["payments"][0]["url"], serde_json::Value::Null);
    assert_eq!(status["payments"].as_array().unwrap().len(), 3);

    // One that lapses unpaid says so, from the webhook.
    let fourth = relay.call(begin()).await.json();
    let fourth_ref = fourth["reference"].as_str().unwrap().to_string();
    let lapsed = relay
        .call(hook(
            &link_event("payment_link.expired", "plink_4", &fourth_ref, "", 0),
            "hook-secret",
        ))
        .await;
    assert_eq!(lapsed.status, StatusCode::OK);
    let status = relay.call(get("/api/billing", &theirs)).await.json();
    assert_eq!(status["payments"][0]["status"], "expired");
    // A webhook for a link this relay never made is acknowledged and let be.
    let foreign = relay
        .call(hook(
            &link_event(
                "payment_link.paid",
                "plink_x",
                "someone-else",
                "pay_x",
                9900,
            ),
            "hook-secret",
        ))
        .await;
    assert_eq!(foreign.status, StatusCode::OK);

    // Paid up a year ahead: no more, until nearer the time.
    relay
        .state
        .accounts
        .db
        .lock()
        .execute(
            "UPDATE users SET paid_until = ?2 WHERE id = ?1",
            rusqlite::params![ana, now + days(350)],
        )
        .unwrap();
    let status = relay.call(get("/api/billing", &theirs)).await.json();
    assert_eq!(status["refusal"], "ahead");
    assert_eq!(relay.call(begin()).await.status, StatusCode::CONFLICT);

    // Five begun in an hour is as many as an account may.
    relay
        .state
        .accounts
        .db
        .lock()
        .execute(
            "UPDATE users SET paid_until = NULL WHERE id = ?1",
            rusqlite::params![ana],
        )
        .unwrap();
    assert_eq!(relay.call(begin()).await.status, StatusCode::CREATED);
    relay
        .state
        .accounts
        .db
        .lock()
        .execute("UPDATE payments SET status = 'expired'", [])
        .unwrap();
    let sixth = relay.call(begin()).await;
    assert_eq!(
        sixth.status,
        StatusCode::TOO_MANY_REQUESTS,
        "{}",
        sixth.body
    );
}

#[tokio::test]
async fn without_razorpay_s_keys_the_plans_are_shown_and_nothing_can_be_bought() {
    let relay = Relay::new("https://pad.example");
    let (_, cookie) = relay.signed_in("1");
    let status = relay
        .call(get(
            "/api/billing",
            &[("cookie", &cookie), ("origin", "https://pad.example")],
        ))
        .await
        .json();
    assert_eq!(status["available"], false);
    assert_eq!(status["refusal"], "unavailable");
    assert_eq!(status["price"]["amount"], 9900);
    let begun = relay
        .call(request(
            "POST",
            "/api/billing/checkout",
            &[
                ("cookie", &cookie),
                ("origin", "https://pad.example"),
                ("x-ajar", "1"),
            ],
            Body::empty(),
        ))
        .await;
    assert_eq!(begun.status, StatusCode::SERVICE_UNAVAILABLE);
    let hooked = relay
        .call(hook(
            &serde_json::json!({ "event": "payment_link.paid" }),
            "x",
        ))
        .await;
    assert_eq!(hooked.status, StatusCode::NOT_FOUND);
    let me = relay
        .call(get(
            "/api/me",
            &[("cookie", &cookie), ("origin", "https://pad.example")],
        ))
        .await
        .json();
    assert_eq!(me["billing"], false);
    assert_eq!(me["paid_until"], serde_json::Value::Null);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_account_on_the_paid_plan_by_configuration_has_nothing_to_pay() {
    let (api, _fake) = fake_razorpay().await;
    let relay = Relay::with_plans(
        "https://pad.example",
        crate::plan::Tiered {
            free: Default::default(),
            paid: Default::default(),
        },
        "github:1",
    )
    .with_razorpay(crate::billing::Razorpay::new("rzp_live_k", "s", None, &api));
    let (_, cookie) = relay.signed_in("1");
    let headers = [
        ("cookie", cookie.as_str()),
        ("origin", "https://pad.example"),
    ];
    let status = relay.call(get("/api/billing", &headers)).await.json();
    assert_eq!(status["plan"], "paid");
    assert_eq!(status["listed"], true);
    assert_eq!(status["refusal"], "listed");
    assert_eq!(status["test"], false);
    let begun = relay
        .call(request(
            "POST",
            "/api/billing/checkout",
            &[
                ("cookie", &cookie),
                ("origin", "https://pad.example"),
                ("x-ajar", "1"),
            ],
            Body::empty(),
        ))
        .await;
    assert_eq!(begun.status, StatusCode::CONFLICT);
    // No webhook secret: the webhook is refused, signed or not.
    let hooked = relay
        .call(hook(
            &serde_json::json!({ "event": "payment_link.paid" }),
            "s",
        ))
        .await;
    assert_eq!(hooked.status, StatusCode::NOT_FOUND);
}

// ------------------------------------------------- a pad, for a program

#[tokio::test]
async fn a_program_puts_reads_lists_and_removes_files_one_at_a_time() {
    let relay = Relay::new("");
    let file = |path: &str| format!("/api/pad/agents-pad/files/{path}");
    let put = |path: &str, headers: &[(&str, &str)], body: Vec<u8>| {
        request("PUT", &file(path), headers, Body::from(body))
    };

    // Nothing yet: a pad is there once it is written to.
    let empty = relay.call(get("/api/pad/agents-pad/files", &[])).await;
    assert_eq!(empty.json()["exists"], false);

    // Text as text, and anything else as it is, by the bytes alone.
    let text = relay
        .call(put("src/main.py", &[], b"print('hi')\n".to_vec()))
        .await;
    assert_eq!(text.status, StatusCode::OK, "{}", text.body);
    assert_eq!(text.json()["text"], true);
    assert_eq!(text.json()["bytes"], 12);
    let png: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0, 1, 2, 0xff, 0xfe, 0];
    let binary = relay.call(put("img/logo.png", &[], png.clone())).await;
    assert_eq!(binary.status, StatusCode::OK, "{}", binary.body);
    assert_eq!(binary.json()["text"], false);

    // Read back as they came — and never as a page.
    let back = relay.call(get(&file("img/logo.png"), &[])).await;
    assert_eq!(back.raw, png);
    assert_eq!(back.headers["content-type"], "application/octet-stream");
    assert_eq!(back.headers["x-content-type-options"], "nosniff");
    let html = relay
        .call(put("page.html", &[], b"<script>alert(1)</script>".to_vec()))
        .await;
    assert_eq!(html.status, StatusCode::OK);
    let served = relay.call(get(&file("page.html"), &[])).await;
    assert_eq!(served.headers["content-type"], "text/plain; charset=utf-8");
    assert_eq!(served.headers["x-content-type-options"], "nosniff");
    assert!(served.headers["content-security-policy"]
        .to_str()
        .unwrap()
        .contains("sandbox"));
    assert_eq!(served.body, "<script>alert(1)</script>");

    // The listing has every file and no contents; the page's own read has
    // the same files, the binary one as base64.
    let listing = relay
        .call(get("/api/pad/agents-pad/files", &[]))
        .await
        .json();
    let paths: Vec<&str> = listing["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, ["img/logo.png", "page.html", "src/main.py"]);
    assert!(listing["files"][0].get("content").is_none());
    assert_eq!(listing["seq"], 3);
    let whole = relay.call(get("/api/pad/agents-pad", &[])).await.json();
    assert_eq!(whole["files"]["img/logo.png"]["encoding"], "base64");
    assert_eq!(whole["files"]["src/main.py"]["content"], "print('hi')\n");

    // Replacing only what was read: the hash that was, or refused.
    let hash = text.json()["hash"].as_str().unwrap().to_string();
    assert_eq!(
        relay.call(get(&file("src/main.py"), &[])).await.headers["etag"],
        format!("\"{hash}\"").as_str()
    );
    let newer = relay
        .call(put(
            "src/main.py",
            &[("if-match", &hash)],
            b"print('two')\n".to_vec(),
        ))
        .await;
    assert_eq!(newer.status, StatusCode::OK, "{}", newer.body);
    let stale = relay
        .call(put(
            "src/main.py",
            &[("if-match", &hash)],
            b"print('three')\n".to_vec(),
        ))
        .await;
    assert_eq!(stale.status, StatusCode::CONFLICT, "{}", stale.body);
    assert_eq!(
        relay.call(get(&file("src/main.py"), &[])).await.body,
        "print('two')\n"
    );

    // Removing, and being told when there was nothing to remove.
    let gone = relay
        .call(request("DELETE", &file("page.html"), &[], Body::empty()))
        .await;
    assert_eq!(gone.status, StatusCode::OK, "{}", gone.body);
    let again = relay
        .call(request("DELETE", &file("page.html"), &[], Body::empty()))
        .await;
    assert_eq!(again.status, StatusCode::NOT_FOUND);
    assert_eq!(
        relay.call(get(&file("page.html"), &[])).await.status,
        StatusCode::NOT_FOUND
    );

    // A path a pad cannot keep is refused, with why.
    let bad = relay.call(put("a/../b.txt", &[], b"x".to_vec())).await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST, "{}", bad.body);
}

#[tokio::test]
async fn a_program_is_held_to_what_a_page_is_in_somebody_s_pad() {
    let relay = Relay::new("");
    let (me, cookie) = relay.signed_in("1");
    let private = relay.owned_pad(me, View::Owner, Edit::Owner);
    let files = format!("/api/pad/{}/files", private.name);
    let one = format!("{files}/secret.txt");
    let mine = relay
        .call(request(
            "PUT",
            &one,
            &[("cookie", &cookie)],
            Body::from("mine"),
        ))
        .await;
    assert_eq!(mine.status, StatusCode::OK, "{}", mine.body);
    // A stranger: not the listing, not the file, not a write, not a removal.
    for (method, uri) in [
        ("GET", &files),
        ("GET", &one),
        ("PUT", &one),
        ("DELETE", &one),
    ] {
        let refused = relay
            .call(request(method, uri, &[], Body::from("theirs")))
            .await;
        assert_eq!(
            refused.status,
            StatusCode::FORBIDDEN,
            "{method} {uri}: {}",
            refused.body
        );
    }
    assert_eq!(
        relay.call(get(&one, &[("cookie", &cookie)])).await.body,
        "mine"
    );

    // And with a view link's code: read, and not changed.
    let shared = relay.owned_pad(me, View::Code, Edit::Owner);
    let at = format!("/api/pad/{}/files/notes.txt", shared.name);
    relay
        .call(request(
            "PUT",
            &at,
            &[("cookie", &cookie)],
            Body::from("read me"),
        ))
        .await;
    let code = shared
        .links
        .iter()
        .find(|l| l.role == crate::accounts::Role::Viewer)
        .expect("a view link")
        .code
        .clone();
    let viewer = [("x-pad-code", code.as_str())];
    assert_eq!(relay.call(get(&at, &viewer)).await.body, "read me");
    let written = relay
        .call(request("PUT", &at, &viewer, Body::from("changed")))
        .await;
    assert_eq!(written.status, StatusCode::FORBIDDEN, "{}", written.body);
}

#[tokio::test]
async fn a_program_is_given_a_free_name_and_told_how_the_api_works() {
    let relay = Relay::new("");
    let named = relay
        .call(request(
            "POST",
            "/api/pads",
            &[("host", "code.example.dev")],
            Body::empty(),
        ))
        .await;
    assert_eq!(named.status, StatusCode::OK, "{}", named.body);
    let named = named.json();
    let name = named["name"].as_str().unwrap();
    assert!(crate::pad::check_name(name).is_ok(), "{name}");
    assert_eq!(named["url"], format!("https://code.example.dev/{name}"));
    assert_eq!(
        named["files"],
        format!("https://code.example.dev/api/pad/{name}/files")
    );
    let local = relay
        .call(request(
            "POST",
            "/api/pads",
            &[("host", "127.0.0.1:8787")],
            Body::empty(),
        ))
        .await
        .json();
    assert!(local["url"]
        .as_str()
        .unwrap()
        .starts_with("http://127.0.0.1:8787/"));

    for root in ["/api", "/api/"] {
        let guide = relay.call(get(root, &[])).await;
        assert_eq!(guide.status, StatusCode::OK);
        assert!(guide.headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/markdown"));
        // What it tells a program to call is what is routed.
        for route in [
            "POST /api/pads",
            "/api/pad/<name>/files/<path>",
            "x-pad-code",
            "If-Match",
            "If-None-Match",
            "x-pad-notify",
        ] {
            assert!(guide.body.contains(route), "the guide does not say {route}");
        }
        // And every way a request of one is refused is in its table.
        let refusals = guide.body.split("## Refusals").nth(1).unwrap();
        for code in [
            400, 403, 404, 405, 408, 409, 410, 413, 415, 422, 429, 500, 503, 507,
        ] {
            assert!(
                refusals.contains(&format!("| `{code}` |")),
                "the guide does not say what a {code} is"
            );
        }
    }
    // And what is not a route is still not found, by any method.
    assert_eq!(
        relay
            .call(request("POST", "/api/", &[], Body::empty()))
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        relay.call(get("/api/nothing", &[])).await.status,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn what_the_guide_says_a_pad_takes_it_takes_and_what_it_refuses_it_refuses() {
    // The guide said `.git/` was taken. It is refused, and a JSON write is
    // all or nothing: a project sent as the guide said, its `.git/` with it,
    // went nowhere.
    let relay = Relay::new("");
    let guide = relay.call(get("/api/", &[])).await.body;
    // Its bullets on paths, as one line each.
    let bullet = |starts: &str| {
        let at = guide
            .find(starts)
            .unwrap_or_else(|| panic!("the guide has no {starts:?}"));
        guide[at..]
            .split("\n- ")
            .next()
            .unwrap()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let refused = bullet("- A path the pad cannot keep is refused with `400`");
    let taken = bullet("- Files under names the page leaves out");
    for (said, path) in [
        ("empty parts", "a//b.txt"),
        ("`..`", "a/../b.txt"),
        ("a backslash", "a%5Cb.txt"),
        ("a control character", "a%09b.txt"),
        ("turns the text's direction around", "a%E2%80%AEtxt.py"),
        ("over 512 bytes", &"x".repeat(513)),
        ("`.git/`", ".git/HEAD"),
        ("`.git/`", "vendor/lib/.git/config"),
        ("`.ajar/`", ".ajar/box.py"),
        ("`.deps/`", ".deps/six.py"),
    ] {
        assert!(refused.contains(said), "the guide does not say {said}");
        let answer = relay
            .call(request(
                "PUT",
                &format!("/api/pad/guide/files/{path}"),
                &[],
                Body::from("x"),
            ))
            .await;
        assert_eq!(answer.status, StatusCode::BAD_REQUEST, "{path}");
        assert!(!answer.body.is_empty(), "{path} was refused without a word");
    }
    for (said, path) in [
        ("`node_modules/`", "node_modules/a/index.js"),
        ("`__pycache__/`", "src/__pycache__/a.py"),
        ("`.pyc`", "a.pyc"),
    ] {
        assert!(taken.contains(said), "the guide does not say {said}");
        let answer = relay
            .call(request(
                "PUT",
                &format!("/api/pad/guide/files/{path}"),
                &[],
                Body::from("x"),
            ))
            .await;
        assert_eq!(answer.status, StatusCode::OK, "{path}: {}", answer.body);
    }

    // The JSON of the guide's own example goes in as it is written there.
    let example = guide.split("--data '").nth(1).unwrap();
    let example = example.split("}' $H").next().unwrap().to_string() + "}";
    let sent = |body: String, kind: &'static str| {
        request(
            "PUT",
            "/api/pad/guide",
            &[("content-type", kind)],
            Body::from(body),
        )
    };
    let made = relay.call(sent(example, "application/json")).await;
    assert_eq!(made.status, StatusCode::OK, "{}", made.body);

    // And these are the refusals its table gives.
    let status = |r: Answer| (r.status, r.body);
    let (code, why) = status(relay.call(sent("{}".into(), "text/plain")).await);
    assert_eq!(code, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{why}");
    let (code, why) = status(relay.call(sent("{".into(), "application/json")).await);
    assert_eq!(code, StatusCode::BAD_REQUEST, "{why}");
    let (code, why) = status(
        relay
            .call(sent(r#"{"files":[]}"#.into(), "application/json"))
            .await,
    );
    assert_eq!(code, StatusCode::UNPROCESSABLE_ENTITY, "{why}");
    let unpadded = r#"{"writes":[{"path":"a.bin","content":"QUJDR","encoding":"base64"}]}"#;
    let (code, why) = status(relay.call(sent(unpadded.into(), "application/json")).await);
    assert_eq!(code, StatusCode::BAD_REQUEST, "{why}");
    let post = request("POST", "/api/pad/guide/files", &[], Body::empty());
    assert_eq!(
        relay.call(post).await.status,
        StatusCode::METHOD_NOT_ALLOWED
    );
    // A name the site keeps is told so, not that it is spelled wrong.
    for uri in ["/api/pad/api", "/api/pad/api/files", "/api/pad/api/files/a"] {
        let answer = relay.call(get(uri, &[])).await;
        assert_eq!(answer.status, StatusCode::BAD_REQUEST);
        assert!(answer.body.contains("reserved"), "{uri}: {}", answer.body);
    }
}

#[tokio::test]
async fn a_program_replaces_and_removes_only_what_it_read() {
    let relay = Relay::new("");
    let at = "/api/pad/p/files/a.txt";
    let send = |method: &'static str, header: &str, value: &str, body: &'static str| {
        relay.call(request(method, at, &[(header, value)], Body::from(body)))
    };
    let conflict = StatusCode::CONFLICT;

    // None there yet: made by one that asks for none, and by no other.
    assert_eq!(send("PUT", "if-match", "*", "x").await.status, conflict);
    let made = send("PUT", "if-none-match", "*", "one").await;
    assert_eq!(made.status, StatusCode::OK, "{}", made.body);
    let refused = send("PUT", "if-none-match", "*", "two").await;
    assert_eq!(refused.status, conflict);
    assert!(
        refused.body.contains("If-None-Match") && !refused.body.contains("page"),
        "said as to a page: {}",
        refused.body
    );
    assert_eq!(relay.call(get(at, &[])).await.body, "one");

    // Its tag as it was given, as a front that compressed it gives it, and
    // among others.
    let mut tag = relay.call(get(at, &[])).await.headers["etag"]
        .to_str()
        .unwrap()
        .to_string();
    for (as_sent, body) in [
        ((|t| t) as fn(String) -> String, "two"),
        (|t| format!("W/{t}"), "three"),
        (|t| format!("\"0000\", W/{t} , \"1111\""), "four"),
        (|t| t.trim_matches('"').to_string(), "five"),
        (|_| "*".to_string(), "six"),
    ] {
        let value = as_sent(tag);
        let written = send("PUT", "if-match", &value, body).await;
        assert_eq!(written.status, StatusCode::OK, "{value}: {}", written.body);
        tag = format!("\"{}\"", written.json()["hash"].as_str().unwrap());
    }
    for not_it in ["\"0000\"", "W/\"0000\"", "\"0000\", \"1111\""] {
        assert_eq!(
            send("PUT", "if-match", not_it, "x").await.status,
            conflict,
            "{not_it}"
        );
        // A removal is held to it as a write is.
        assert_eq!(
            send("DELETE", "if-match", not_it, "").await.status,
            conflict,
            "{not_it}"
        );
    }
    // Asked to be held to something, and not told what.
    assert_eq!(
        send("PUT", "if-match", "", "x").await.status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(relay.call(get(at, &[])).await.body, "six");
    let gone = send("DELETE", "if-match", &format!("W/{tag}"), "").await;
    assert_eq!(gone.status, StatusCode::OK, "{}", gone.body);
    assert_eq!(
        send("DELETE", "if-match", "*", "").await.status,
        StatusCode::NOT_FOUND
    );
}

// ------------------------------------- a file sent without being loaded

#[tokio::test]
async fn a_file_is_sent_a_piece_at_a_time_and_holds_its_place_until_it_has_gone() {
    // It was read whole and decoded in memory, and its read slot went back
    // before a byte was sent: six reads of one 48 MB file together had the
    // relay killed for the memory (review of 23 December).
    let relay = Relay::new("");
    let line = "a \"quoted\" line, a \\ and caf\u{e9} \u{1f600}\n";
    let text = line.repeat(3 * 1024 * 1024 / line.len()).into_bytes();
    let binary: Vec<u8> = (0..3_000_001u32).map(|i| (i * 31 % 256) as u8).collect();
    for (path, bytes) in [("a.txt", &text), ("a.bin", &binary), ("empty", &Vec::new())] {
        let put = request(
            "PUT",
            &format!("/api/pad/p/files/{path}"),
            &[],
            Body::from(bytes.clone()),
        );
        assert_eq!(relay.call(put).await.status, StatusCode::OK);
    }
    let free = || {
        // The address's slots, by how many more it can take, and the relay's.
        let now = std::time::Instant::now();
        let quota = &relay.state.quota;
        let claims: Vec<_> =
            std::iter::from_fn(|| quota.claim(CALLER.ip(), now, crate::quota::Kind::Read).ok())
                .collect();
        (claims.len(), relay.state.reading.available_permits())
    };
    let all = free();
    let ask = |path: &str| {
        let mut request = get(&format!("/api/pad/p/files/{path}"), &[]);
        request.extensions_mut().insert(ConnectInfo(CALLER));
        crate::router(relay.state.clone(), None).oneshot(request)
    };
    for (path, bytes) in [("a.txt", &text), ("a.bin", &binary), ("empty", &Vec::new())] {
        let response = ask(path).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_LENGTH],
            bytes.len().to_string()
        );
        let mut body = response.into_body().into_data_stream();
        let mut got = Vec::new();
        while let Some(piece) = body.next().await {
            let piece = piece.unwrap();
            assert!(
                piece.len() <= crate::READ_CHUNK + 4,
                "{} bytes of {path} in memory at once",
                piece.len()
            );
            assert_eq!(
                free(),
                (all.0 - 1, all.1 - 1),
                "a file being sent held no place"
            );
            got.extend_from_slice(&piece);
        }
        drop(body);
        assert!(got == *bytes, "{path} did not come back as it was");
        assert_eq!(free(), all, "a file sent kept its place");
    }
    // A reader that goes away part way gives its place back too.
    let mut body = ask("a.txt").await.unwrap().into_body().into_data_stream();
    body.next().await.unwrap().unwrap();
    assert_eq!(free(), (all.0 - 1, all.1 - 1));
    drop(body);
    assert_eq!(free(), all);
}

// --------------------------------------------- names tried until one is there

#[tokio::test]
async fn an_address_trying_names_is_told_of_no_pad_by_any_route() {
    let mut relay = Relay::new("");
    relay.state.trust_forwarded = true;
    let pads = &relay.state.pads;
    pads.write("known", &[put("a.txt", "x")]).unwrap();
    pads.write("a-secret-name", &[put("a.txt", "x")]).unwrap();
    let (me, cookie) = relay.signed_in("1");
    let mine = relay.owned_pad(me, View::Code, Edit::Owner);
    let code = &mine.links[0].code;

    assert_eq!(
        relay.call(get("/api/pad/known", &[])).await.status,
        StatusCode::OK
    );
    // One name asked after many times over is one.
    for _ in 0..2 * crate::quota::MAX_ABSENT_PER_WINDOW {
        let r = relay.call(get("/api/pad/guess-0", &[])).await;
        assert_eq!(r.status, StatusCode::OK);
    }
    for i in 1..crate::quota::MAX_ABSENT_PER_WINDOW {
        let r = relay.call(get(&format!("/api/pad/guess-{i}"), &[])).await;
        assert_eq!(r.status, StatusCode::OK, "{i}: {}", r.body);
    }
    // From here nothing tells a name with a pad from one without: not
    // whether the pad is there, not its files, history, output or preview,
    // and not what a write to it would be answered.
    for (method, rest, body) in [
        ("GET", "", ""),
        ("GET", "/files", ""),
        ("GET", "/files/a.txt", ""),
        ("GET", "/history", ""),
        ("GET", "/history/1", ""),
        ("GET", "/run", ""),
        ("PUT", "/files/b.txt", "x"),
        ("DELETE", "/files/a.txt", ""),
        ("POST", "/history", ""),
        ("PUT", "", r#"{"writes":[]}"#),
    ] {
        let mut told = Vec::new();
        for name in ["a-secret-name", "nobody-has-this"] {
            let answer = relay
                .call(request(
                    method,
                    &format!("/api/pad/{name}{rest}"),
                    &[("content-type", "application/json")],
                    Body::from(body),
                ))
                .await;
            assert_eq!(
                answer.status,
                StatusCode::TOO_MANY_REQUESTS,
                "{method} {rest}: {}",
                answer.body
            );
            told.push(answer.body);
        }
        assert_eq!(told[0], told[1]);
        assert!(told[0].contains("wait a minute"), "{}", told[0]);
    }
    let preview = relay.call(get("/api/unfurl/a-secret-name", &[])).await;
    assert_eq!(preview.status, StatusCode::TOO_MANY_REQUESTS);

    // Whoever else is at that address goes on in the pad they have, in a new
    // one they had begun, and in one they were given the link or the
    // ownership of; and other addresses are none the wiser.
    for (uri, headers) in [
        ("/api/pad/known".to_string(), vec![]),
        ("/api/pad/guess-7".to_string(), vec![]),
        (
            format!("/api/pad/{}", mine.name),
            vec![("cookie", cookie.as_str())],
        ),
        (
            format!("/api/pad/{}/files", mine.name),
            vec![("x-pad-code", code.as_str())],
        ),
    ] {
        let answer = relay.call(get(&uri, &headers)).await;
        assert_eq!(answer.status, StatusCode::OK, "{uri}: {}", answer.body);
    }
    let begun = write(
        "guess-7",
        &[],
        serde_json::json!([{"path": "a.txt", "content": "x"}]),
    );
    assert_eq!(relay.call(begun).await.status, StatusCode::OK);
    let elsewhere = relay
        .call_from("203.0.113.9", get("/api/pad/a-secret-name", &[]))
        .await;
    assert_eq!(elsewhere.status, StatusCode::OK);
    assert_eq!(elsewhere.json()["exists"], true);
}

#[tokio::test]
async fn a_class_behind_one_address_opens_a_hundred_new_pads_in_a_minute() {
    // Each as a page does: the pad, its history and its last run asked after
    // while there is none, the starter saved, and the pad read again as
    // others arrive. And then all of them in the teacher's.
    let relay = Relay::new("");
    relay
        .state
        .pads
        .write("the-teachers", &[put("a.txt", "x")])
        .unwrap();
    let people = (0..100).map(|i| {
        let relay = &relay;
        async move {
            let pad = format!("/api/pad/brisk-cedar-{i:06}");
            let ok = |answer: Answer, what: &str| {
                assert!(
                    answer.status.is_success(),
                    "{what} for {i}: {} {}",
                    answer.status,
                    answer.body
                )
            };
            ok(relay.call(get(&pad, &[("x-pad-open", "1")])).await, "open");
            ok(relay.call(get(&pad, &[])).await, "read");
            ok(
                relay.call(get(&format!("{pad}/history"), &[])).await,
                "history",
            );
            ok(relay.call(get(&format!("{pad}/run"), &[])).await, "run");
            let starter = serde_json::json!([{"path": "main.py", "content": "print(1)"}]);
            ok(
                relay
                    .call(write(&pad["/api/pad/".len()..], &[], starter))
                    .await,
                "save",
            );
            for _ in 0..3 {
                ok(relay.call(get(&pad, &[])).await, "read again");
                ok(
                    relay.call(get("/api/pad/the-teachers", &[])).await,
                    "the teacher's",
                );
            }
        }
    });
    // A few at a time: thirty-two reads at once is another limit.
    futures_util::stream::iter(people)
        .buffer_unordered(20)
        .collect::<Vec<()>>()
        .await;
}

// --------------------------------------- S8: one address's saves, and others'

#[test]
fn a_lock_nobody_has_is_let_go_and_one_in_use_is_not() {
    // One per account that had ever written, for as long as the relay ran.
    // Letting go of one that is held would be two saves with the same turn.
    let all: crate::Shared<u32, tokio::sync::Mutex<()>> = Default::default();
    let one = |key| crate::shared(&all, key, Default::default);
    let held = one(0).try_lock_owned().unwrap();
    for key in 1..5000 {
        one(key);
    }
    assert!(all.lock().len() <= 1024, "{} kept", all.lock().len());
    assert!(
        one(0).try_lock().is_err(),
        "another in place of the one held"
    );
    crate::unshare(&all);
    assert_eq!(all.lock().len(), 1);
    assert!(one(0).try_lock().is_err());
    drop(held);
    crate::unshare(&all);
    assert!(all.lock().is_empty());
}

#[tokio::test]
async fn saves_waiting_their_turn_hold_up_nobody_else_s() {
    let mut relay = Relay::new("");
    relay.state.trust_forwarded = true;
    let one = |name: &str, headers: &[(&str, &str)]| {
        write(
            name,
            headers,
            serde_json::json!([{ "path": "a.txt", "content": "hello" }]),
        )
    };
    let (me, cookie) = relay.signed_in("1");
    let mine = relay.owned_pad(me, View::Owner, Edit::Owner);
    let there = relay.state.pads.write("busy", &[put("big.txt", "x")]);
    assert_eq!(there.unwrap(), 1);
    let hash = relay.state.pads.hash_at("busy", "big.txt").unwrap();
    let edit = || {
        let insert = serde_json::json!([{ "at": 0, "remove": 0, "insert": "y" }]);
        write(
            "busy",
            &[],
            serde_json::json!([{ "path": "big.txt", "base": hash, "edits": insert }]),
        )
    };
    let file = ("busy".to_string(), "big.txt".to_string());
    // Somebody's long save under way: to an account's pad, and an edit of a
    // large file in an open one.
    let turns = (
        crate::shared(&relay.state.account_writes, me, Default::default)
            .lock_owned()
            .await,
        crate::shared(&relay.state.file_edits, file, Default::default)
            .lock_owned()
            .await,
    );
    // More behind them than there are permits, half to each.
    let waiting: Vec<_> = (0..crate::WRITE_PERMITS + 10)
        .map(|i| {
            let mut request = match i % 2 {
                0 => one(&mine.name, &[("cookie", &cookie)]),
                _ => edit(),
            };
            // From one address, or all of them from their own.
            let from = if i < 40 {
                "198.51.100.200".to_string()
            } else {
                format!("203.0.113.{i}")
            };
            request
                .headers_mut()
                .insert("x-forwarded-for", from.parse().unwrap());
            send(&relay, request)
        })
        .collect();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(waiting.iter().all(|save| !save.is_finished()));
    assert_eq!(
        relay.state.writing.available_permits(),
        crate::WRITE_PERMITS,
        "saves waiting for their turn held permits"
    );
    let saved = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        relay.call_from("198.51.100.200", one("other", &[])),
    )
    .await
    .expect("a save waited for others', from its own address or another");
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    // Nor does whoever has another file of that pad.
    let saved = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        relay.call_from("192.0.2.2", one("busy", &[])),
    )
    .await
    .expect("a save to one file waited for an edit of another");
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    drop(turns);
    // The account's go in one after another. Of the edits, all made against
    // one version, the first does, and the rest find it gone when their turn
    // comes.
    let mut answers = Vec::new();
    for save in waiting {
        answers.push(save.await.unwrap());
    }
    let edits: Vec<_> = answers.iter().skip(1).step_by(2).collect();
    let count = |status| edits.iter().filter(|s| ***s == status).count();
    assert_eq!(count(StatusCode::OK), 1);
    assert_eq!(count(StatusCode::CONFLICT), edits.len() - 1);
    assert!(answers.iter().step_by(2).all(|s| *s == StatusCode::OK));
}

#[tokio::test]
async fn one_address_s_saves_leave_half_the_permits_to_the_rest() {
    let mut relay = Relay::new("");
    relay.state.trust_forwarded = true;
    let body = |i: usize| serde_json::json!([{ "path": "a.txt", "content": i.to_string() }]);
    // Its share taken: as many saves of its own being stored.
    let busy: std::net::IpAddr = "198.51.100.200".parse().unwrap();
    let share = crate::shared(&relay.state.writing_from, busy, || {
        tokio::sync::Semaphore::new(crate::ADDRESS_WRITE_PERMITS)
    });
    let held = share
        .clone()
        .acquire_many_owned(crate::ADDRESS_WRITE_PERMITS as u32)
        .await
        .unwrap();
    let mut another = write("p", &[], body(0));
    another
        .headers_mut()
        .insert("x-forwarded-for", busy.to_string().parse().unwrap());
    let another = send(&relay, another);
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(
        !another.is_finished(),
        "an address past its share was not made to wait"
    );
    let saved = relay.call_from("192.0.2.1", write("q", &[], body(1))).await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    drop(held);
    // Waited for, and not refused: a class saving at once is this.
    assert_eq!(another.await.unwrap(), StatusCode::OK);
    let class: Vec<_> = (0..100)
        .map(|i| send(&relay, write(&format!("pupil-{i}"), &[], body(i))))
        .collect();
    for save in class {
        assert_eq!(save.await.unwrap(), StatusCode::OK);
    }
}

#[tokio::test]
async fn a_body_is_read_off_the_threads_that_carry_sessions() {
    // Two on the box: 33 MB of JSON parsed on one held up half of
    // everybody's keystrokes. Here there is one, which is this test's.
    let relay = Relay::new("");
    let carrying = std::thread::current().id();
    let (_, read_on) = crate::store_writes(
        &relay.state,
        &HeaderMap::new(),
        CALLER,
        "p",
        crate::PARSE_HERE + 1,
        move || Ok((vec![put("a.txt", "x")], std::thread::current().id())),
    )
    .await
    .unwrap();
    assert_ne!(read_on, carrying);
}

// ------------------------------------------ a lapsed pad, and its name since

#[tokio::test]
async fn a_pad_made_at_a_lapsed_one_s_name_has_none_of_its_files() {
    // The name is free once the pad has lapsed, and its files are there until
    // the hourly sweep: pinned as the new owner's, they came back.
    let relay = Relay::new("");
    let pads = &relay.state.pads;
    pads.write("demo", &[put("old.txt", "a stranger's words")])
        .unwrap();
    pads.keep_now("demo", crate::plan::Tier::Open).unwrap();
    pads.set_touched(
        "demo",
        crate::pad::LEASE + std::time::Duration::from_secs(60),
    );
    let (_, cookie) = relay.signed_in("1");
    let made = relay
        .call(request(
            "POST",
            "/api/my/pads",
            &[
                ("cookie", &cookie),
                ("x-ajar", "1"),
                ("content-type", "application/json"),
            ],
            Body::from(r#"{"name":"demo"}"#),
        ))
        .await;
    assert_eq!(made.status, StatusCode::CREATED, "{}", made.body);
    let mine = [("cookie", cookie.as_str())];
    let read = relay.call(get("/api/pad/demo", &mine)).await;
    assert_eq!(read.json()["exists"], false, "{}", read.body);
    let history = relay.call(get("/api/pad/demo/history", &mine)).await;
    assert!(!history.body.contains("\"id\""), "{}", history.body);
}

#[tokio::test]
async fn a_page_is_not_told_a_pad_begun_again_is_the_one_it_has() {
    let relay = Relay::new("");
    let pads = &relay.state.pads;
    for i in 0..5 {
        pads.write("p", &[put("a.txt", &format!("old {i}"))])
            .unwrap();
    }
    let had = relay
        .call(get("/api/pad/p", &[("x-pad-open", "1")]))
        .await
        .json();
    let since = format!("5.{}", had["created_ms"]);
    let again = [("x-pad-seq", "5"), ("x-pad-since", since.as_str())];
    let same = relay.call(get("/api/pad/p", &again)).await;
    assert_eq!(same.json()["unchanged"], true, "{}", same.body);

    // Lapsed while the tab slept, and somebody else's since.
    pads.set_touched("p", crate::pad::LEASE + std::time::Duration::from_secs(60));
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    pads.write("p", &[put("b.txt", "somebody else's")]).unwrap();
    for headers in [&again[..], &again[..1]] {
        let theirs = relay.call(get("/api/pad/p", headers)).await;
        assert!(theirs.json().get("unchanged").is_none(), "{}", theirs.body);
        assert!(theirs.body.contains("somebody else's"), "{}", theirs.body);
    }
    // At the same number of saves too.
    for i in 0..4 {
        pads.write("p", &[put("b.txt", &i.to_string())]).unwrap();
    }
    let theirs = relay.call(get("/api/pad/p", &again)).await;
    assert_eq!(theirs.json()["seq"], 5);
    assert!(theirs.json().get("unchanged").is_none(), "{}", theirs.body);
}

// --------------------------------------------- what the server's own faults say

#[tokio::test]
async fn a_store_that_fails_says_so_in_the_journal_and_not_to_whoever_asked() {
    #[derive(Clone, Default)]
    struct Journal(Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for Journal {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let journal = Journal::default();
    let writer = journal.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(move || writer.clone())
        .finish();
    let (status, told) = tracing::subscriber::with_default(subscriber, || {
        crate::refuse(crate::pad::Error::Io("blob 12ab: disk I/O error".into()))
    });
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(
        !told.contains("blob") && told.contains("try again"),
        "{told}"
    );
    let journal = String::from_utf8(journal.0.lock().unwrap().clone()).unwrap();
    assert!(
        journal.contains("ERROR") && journal.contains("blob 12ab: disk I/O error"),
        "{journal}"
    );

    // And a file whose blob is gone is a 500 in those words, not a stream
    // that stops.
    let relay = Relay::new("");
    relay.state.pads.write("p", &[put("a.txt", "x")]).unwrap();
    std::fs::remove_dir_all(relay.dir.0.join("pads").join("blobs")).unwrap();
    let answer = relay.call(get("/api/pad/p/files/a.txt", &[])).await;
    assert_eq!(answer.status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(answer.body, told);
}
