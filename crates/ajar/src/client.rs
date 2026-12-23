//! The agent's connection to the relay, with reconnect.
//!
//! The agent always dials out. That is the whole reason there are no inbound
//! ports, no firewall rules and no NAT configuration to explain to anyone.
//!
//! The process survives the socket. Terminals keep running while we're
//! disconnected and their ring buffers keep filling, so a blip costs nothing
//! but the frames that would have been in flight.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use ajar_proto::{Channel, Cipher, Control, Direction, Frame, Participant};
use anyhow::{anyhow, Context, Result};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tracing::debug;

use crate::outbound::{queues, Gathering, Outbound, Queued, Unanswered, Waiting};

const BACKOFF_BASE: Duration = Duration::from_millis(250);
const BACKOFF_MAX: Duration = Duration::from_secs(8);
/// After the first two tries, this many a second apart before the wait
/// starts to double: half a minute.
const STEADY_TRIES: u32 = 30;

/// How long to wait before try number `attempt`, counted from 0.
///
/// A quarter of a second, a half, then a second at a time for half a minute,
/// and only then doubling to eight. It doubled from the start until
/// 20 November, so a connection that came back after ten seconds — a laptop
/// changing networks, a relay restarting for a deploy — was not tried again
/// for up to six more, with every guest looking at "the host's connection
/// dropped". A try that cannot reach the relay costs nothing but a refused
/// connection.
fn backoff(attempt: u32) -> Duration {
    match attempt {
        0 => BACKOFF_BASE,
        1 => BACKOFF_BASE * 2,
        a if a < 2 + STEADY_TRIES => Duration::from_secs(1),
        a => Duration::from_secs(1)
            .saturating_mul(2u32.saturating_pow(a - (1 + STEADY_TRIES)))
            .min(BACKOFF_MAX),
    }
}

/// That wait, or as little as half of it. Every agent a relay had loses it in
/// the same moment, and without this they all came back in the same one, and
/// went on doing so.
fn spread(wait: Duration) -> Duration {
    wait.mul_f64(rand::random_range(0.5..=1.0))
}

/// How often the agent asks the relay whether it is still there.
const PING_EVERY: Duration = Duration::from_secs(15);
/// Silence for this long, pings included, and the connection is gone.
///
/// A socket can die without either end being told — a laptop lid closed on
/// one network and opened on another — and nothing on it is ever read again.
/// Without asking, the agent sat on that socket looking connected while
/// guests waited for a host that was never coming back.
const SILENT_FOR: Duration = Duration::from_secs(45);

/// How long the relay is given for each thing it alone can finish.
#[derive(Clone, Copy)]
struct Patience {
    /// To be reached, and to answer the hello.
    ///
    /// Nothing else ends an attempt on a network that takes packets and gives
    /// nothing back: the system stops trying to reach an address after a
    /// minute or two, and nobody ever stops waiting for an answer over a
    /// connection already made, so the agent waited for one for good. Half a
    /// minute is five round trips (TCP, TLS, the upgrade, the hello) of up to
    /// six seconds each, and at 64 kbit/s time for a hello naming every guest
    /// a session remembers (`MAX_ADMITTED`, 69 KB of it, nine seconds): a slow
    /// line that works gets through. It is short enough that a second attempt
    /// begins inside the 45 seconds the relay holds a session for its host.
    answer: Duration,
    /// To take one frame off our hands. The relay gives up on a socket it has
    /// had nothing whole from for a minute, so a frame that takes longer than
    /// that is one it will not be there for.
    take: Duration,
}

const PATIENCE: Patience = Patience {
    answer: Duration::from_secs(30),
    take: Duration::from_secs(60),
};

#[derive(Debug)]
pub enum RelayEvent {
    /// Registered with the relay. `resumed` means the relay still had our
    /// session from before the drop, so guests never lost it.
    ///
    /// `participants` is who the relay says is here *now*. It is the only
    /// account of joins and leaves that happened while we were away — those
    /// notices were sent to a host that was not connected, and are gone.
    Connected {
        resumed: bool,
        participants: Vec<Participant>,
    },
    Disconnected(String),
    Frame(Frame),
    /// The relay refused us outright — a taken session id, say. Not retryable.
    Refused(String),
}

pub struct RelayHandle {
    /// Frames to put on the wire. Sends while disconnected are dropped, which
    /// is correct: the ring buffers already hold the terminal output a guest
    /// needs, and replaying it here would duplicate it.
    pub outbound: Outbound,
    pub events: UnboundedReceiver<RelayEvent>,
    shutdown: Arc<AtomicBool>,
}

impl RelayHandle {
    /// A handle that survives moving `events` out of this struct.
    pub fn shutdown_handle(&self) -> Shutdown {
        Shutdown(self.shutdown.clone())
    }
}

/// Stops the supervisor reconnecting. Trigger it after sending
/// `Control::Close`, or the agent will dial straight back in.
#[derive(Clone)]
pub struct Shutdown(Arc<AtomicBool>);

impl Shutdown {
    pub fn trigger(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Hashes of the secrets of guests this session has let in, which a
/// restarted relay is told on the way back so a locked session still knows
/// them.
pub type Admitted = Arc<std::sync::Mutex<std::collections::BTreeSet<String>>>;

/// `cipher` seals everything on a content channel as it goes out and opens
/// it as it comes in. Doing it here, at the one place frames touch the
/// socket, is what keeps the rest of the agent unaware that it exists.
pub fn spawn(
    url: String,
    hello: Control,
    cipher: Cipher,
    locked: Arc<AtomicBool>,
    admitted: Admitted,
) -> RelayHandle {
    let (out_tx, mut out_rx) = queues();
    let (ev_tx, ev_rx) = mpsc::unbounded_channel::<RelayEvent>();
    let shutdown = Arc::new(AtomicBool::new(false));
    let flag = shutdown.clone();

    tokio::spawn(async move {
        let mut attempt: u32 = 0;
        loop {
            if flag.load(Ordering::SeqCst) {
                return;
            }
            // Made afresh for each attempt: the lock, and who is in, may
            // have changed since the last.
            let current = hello_now(&hello, &locked, &admitted);
            let current = Hello {
                message: current,
                locked: &locked,
            };
            match session(
                &url,
                current,
                &cipher,
                &mut out_rx,
                &ev_tx,
                &mut attempt,
                PATIENCE,
            )
            .await
            {
                Ok(Outcome::Closed) => {
                    let _ = ev_tx.send(RelayEvent::Disconnected("relay closed".into()));
                }
                // Three refusals are about the moment, not the session, and
                // giving up on them ended every terminal on the machine.
                // `host_taken` is the relay still holding our previous socket
                // — half-open after a sleep or a network change — until it
                // notices; `rate_limited` is a flaky network reconnecting
                // faster than the relay allows; `unavailable` is the relay
                // unable to check its accounts just now, which it refuses
                // rather than guess (since 18 October). All clear by waiting.
                Ok(Outcome::Refused { code, message })
                    if code == "host_taken" || code == "rate_limited" || code == "unavailable" =>
                {
                    let _ = ev_tx.send(RelayEvent::Disconnected(format!("{code}: {message}")));
                    // At least a few seconds, and longer each time: a relay
                    // holding a stale socket takes that long to let it go,
                    // and one that is turning connections away is not helped
                    // by more of them.
                    attempt = attempt.max(2 + STEADY_TRIES);
                }
                Ok(Outcome::Refused { code, message }) => {
                    let _ = ev_tx.send(RelayEvent::Refused(format!("{code}: {message}")));
                    return;
                }
                Err(e) => {
                    let _ = ev_tx.send(RelayEvent::Disconnected(reason(&e)));
                }
            }
            if flag.load(Ordering::SeqCst) {
                return;
            }
            let delay = spread(backoff(attempt));
            attempt = attempt.saturating_add(1);
            drain_for(&mut out_rx, delay).await;
        }
    });

    RelayHandle {
        outbound: out_tx,
        events: ev_rx,
        shutdown,
    }
}

/// What went wrong, with its causes. "connecting to relay at …" alone said
/// where, never why — no certificates, no such host and a refused port all
/// read the same. A cause that only repeats the one before it is left out.
fn reason(e: &anyhow::Error) -> String {
    let mut out = String::new();
    for cause in e.chain() {
        let said = cause.to_string();
        if out.contains(&said) {
            continue;
        }
        if !out.is_empty() {
            out.push_str(": ");
        }
        out.push_str(&said);
    }
    // The one cause with a fix the person can make on the spot.
    if out.contains("no native root CA certificates") {
        out.push_str(" — install your system's CA certificates (the ca-certificates package)");
    }
    out
}

enum Outcome {
    Closed,
    Refused { code: String, message: String },
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// What an attempt introduces itself with, and the lock as it is by the time
/// it is answered.
struct Hello<'a> {
    message: Control,
    locked: &'a AtomicBool,
}

/// The relay reached, and what it said.
struct Greeted {
    sink: SplitSink<Socket, Message>,
    source: SplitStream<Socket>,
    answer: Control,
    /// What it said before that. The two halves of the relay that speak to a
    /// host are not one, so somebody joining in the same moment can be
    /// announced first; it is news for after the welcome.
    early: Vec<Frame>,
}

async fn greet(url: &str, hello: &Control) -> Result<Greeted> {
    // Nagle's algorithm off: it holds a small write back until the one before
    // it is acknowledged, and nearly everything sent here is small and wanted
    // now — a key's echo, a line of output, an edit. A command's output came
    // a round trip late for it, behind its own first frame.
    let (stream, response) = tokio_tungstenite::connect_async_with_config(url, None, true)
        .await
        .with_context(|| format!("connecting to relay at {url}"))?;
    debug!("relay handshake: {}", response.status());
    let (mut sink, mut source) = stream.split();

    sink.send(Message::Binary(
        Frame::json(Channel::Control, ajar_proto::TARGET_ALL, hello)?
            .encode()
            .into(),
    ))
    .await?;

    // The relay answers a hello with welcome or error. Anything on another
    // channel means we are not talking to a relay.
    let mut early = Vec::new();
    loop {
        let frame = match source.next().await {
            Some(Ok(Message::Binary(b))) => match Frame::decode(&b) {
                Ok(f) if f.channel == Channel::Control => f,
                Ok(_) => return Err(anyhow!("relay sent a non-control frame before welcome")),
                Err(e) => {
                    debug!("dropping malformed frame during handshake: {e}");
                    continue;
                }
            },
            Some(Ok(_)) => continue,
            Some(Err(e)) => return Err(e.into()),
            None => return Err(anyhow!("relay closed during handshake")),
        };
        match frame.parse_json::<Control>()? {
            answer @ (Control::Welcome { .. } | Control::Error { .. }) => {
                return Ok(Greeted {
                    sink,
                    source,
                    answer,
                    early,
                })
            }
            _ => early.push(frame),
        }
    }
}

/// Put one message on the wire, or say that the relay will not take it: a
/// peer that has stopped reading leaves a write waiting for ever, and while it
/// waited nothing here looked at whether the relay was still answering.
/// Returns how long it took.
async fn put(
    sink: &mut SplitSink<Socket, Message>,
    message: Message,
    within: Duration,
) -> Result<Duration> {
    let began = tokio::time::Instant::now();
    match tokio::time::timeout(within, sink.send(message)).await {
        Ok(sent) => sent.map(|()| began.elapsed()).map_err(Into::into),
        Err(_) => Err(anyhow!("the relay stopped taking what is sent to it")),
    }
}

/// Seal a frame and put it on the wire, with a question after it when there is
/// one to ask. Returns how long it took.
async fn write(
    sink: &mut SplitSink<Socket, Message>,
    queued: Queued,
    cipher: &Cipher,
    unanswered: &mut Unanswered,
    patience: Patience,
) -> Result<Duration> {
    let bytes = queued.frame.seal(cipher, Direction::HostToGuest).encode();
    let mut took = put(sink, Message::Binary(bytes.into()), patience.take).await?;
    if let Some(ask) = queued.counted.and_then(|counted| unanswered.sent(counted)) {
        took += put(sink, Message::Ping(ask.into()), patience.take).await?;
    }
    Ok(took)
}

async fn session(
    url: &str,
    hello: Hello<'_>,
    cipher: &Cipher,
    out_rx: &mut Waiting,
    ev_tx: &UnboundedSender<RelayEvent>,
    attempt: &mut u32,
    patience: Patience,
) -> Result<Outcome> {
    let greeted = {
        let greeting = tokio::time::timeout(patience.answer, greet(url, &hello.message));
        tokio::pin!(greeting);
        loop {
            tokio::select! {
                greeted = &mut greeting => break greeted.map_err(|_| {
                    anyhow!("no answer from the relay at {url} in {:?}", patience.answer)
                })??,
                // Not kept for the relay to be told, as while waiting between
                // attempts (`drain_for`): it would only be said twice.
                unsent = out_rx.recv() => if unsent.is_none() {
                    return Ok(Outcome::Closed);
                },
            }
        }
    };
    let Greeted {
        mut sink,
        mut source,
        answer,
        early,
    } = greeted;
    let participants = match answer {
        Control::Welcome { participants, .. } => participants,
        Control::Error { code, message } => return Ok(Outcome::Refused { code, message }),
        other => return Err(anyhow!("unexpected first message from relay: {other:?}")),
    };
    // Connected, so the next drop is a fresh blip and starts from the shortest
    // wait. Without this the count only ever grew: after a handful of drops in
    // one long session every reconnect waited the full eight seconds, and the
    // guests' "host away" lasted that much longer each time.
    *attempt = 0;
    // The lock, if it was turned since the hello was written: nothing else
    // would tell the relay, and the panel says it is so.
    let locked = hello.locked.load(Ordering::SeqCst);
    if !matches!(hello.message, Control::Hello { locked: said, .. } if said == locked) {
        let frame = Frame::json(
            Channel::Control,
            ajar_proto::TARGET_ALL,
            &Control::Lock { locked },
        )?;
        put(
            &mut sink,
            Message::Binary(frame.encode().into()),
            patience.take,
        )
        .await?;
    }
    let _ = ev_tx.send(RelayEvent::Connected {
        resumed: participants.len() > 1,
        participants,
    });
    for frame in early {
        let _ = ev_tx.send(RelayEvent::Frame(frame));
    }

    let mut ping = tokio::time::interval(PING_EVERY);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut heard = tokio::time::Instant::now();
    let mut unanswered = Unanswered::default();
    let mut gathering = Gathering::default();
    loop {
        tokio::select! {
            _ = ping.tick() => {
                if heard.elapsed() > SILENT_FOR {
                    return Err(anyhow!("the relay stopped answering"));
                }
                heard += put(&mut sink, Message::Ping(Vec::new().into()), patience.take).await?;
            }
            outgoing = out_rx.recv() => {
                let Some(queued) = outgoing else { return Ok(Outcome::Closed) };
                for queued in gathering.then(queued, unanswered.behind()) {
                    // Nothing is read while this is written, so the time it
                    // takes is not the relay's silence.
                    heard += write(&mut sink, queued, cipher, &mut unanswered, patience).await?;
                }
            }
            incoming = source.next() => {
                heard = tokio::time::Instant::now();
                match incoming {
                    Some(Ok(Message::Binary(b))) => match Frame::decode(&b) {
                        Ok(f) => match f.open(cipher, Direction::GuestToHost) {
                            Ok(f) => {
                                if ev_tx.send(RelayEvent::Frame(f)).is_err() {
                                    return Ok(Outcome::Closed);
                                }
                            }
                            // Wrong key, or a frame that was interfered with.
                            // Neither is worth guessing at.
                            Err(e) => debug!("dropping unreadable frame: {e}"),
                        },
                        Err(e) => debug!("dropping malformed frame: {e}"),
                    },
                    Some(Ok(Message::Pong(answer))) => {
                        unanswered.answered(&answer);
                        if !unanswered.behind() {
                            if let Some(queued) = gathering.caught_up() {
                                heard += write(&mut sink, queued, cipher, &mut unanswered, patience)
                                    .await?;
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => return Ok(Outcome::Closed),
                    Some(Ok(_)) => {}
                    Some(Err(e)) => return Err(e.into()),
                }
            }
        }
    }
}

/// The host's hello as it stands now: the lock, the protocol, and the guests
/// it vouches for.
fn hello_now(hello: &Control, locked: &AtomicBool, admitted: &Admitted) -> Control {
    match hello {
        Control::Hello {
            session,
            role,
            host_key,
            ..
        } => Control::Hello {
            session: session.clone(),
            role: *role,
            locked: locked.load(Ordering::SeqCst),
            protocol: ajar_proto::PROTOCOL_VERSION,
            code: None,
            host_key: host_key.clone(),
            resume: None,
            admitted: admitted
                .lock()
                .map(|set| set.iter().cloned().collect())
                .unwrap_or_default(),
        },
        other => other.clone(),
    }
}

/// Wait out the backoff while throwing away anything the app tries to send.
/// Terminal output produced during a disconnect lives in the ring buffers;
/// queueing it here would only replay it twice.
async fn drain_for(out_rx: &mut Waiting, delay: Duration) {
    let deadline = tokio::time::sleep(delay);
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => return,
            dropped = out_rx.recv() => {
                if dropped.is_none() {
                    return;
                }
            }
        }
    }
}

/// Turns `http(s)://host` or `ws(s)://host` into the websocket endpoint.
pub fn ws_url(base: &str) -> Result<String> {
    let base = base.trim_end_matches('/');
    let url = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if base.starts_with("ws://") || base.starts_with("wss://") {
        base.to_string()
    } else {
        return Err(anyhow!(
            "relay address must start with http://, https://, ws:// or wss://"
        ));
    };
    Ok(format!("{url}/ws"))
}

/// The address a guest opens in a browser.
pub fn join_url(base: &str, session: &str) -> String {
    format!("{}/j/{session}", base.trim_end_matches('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failure_says_why_once() {
        let inner = std::io::Error::new(std::io::ErrorKind::NotFound, "no such host");
        let e = anyhow::Error::new(inner).context("connecting to relay at wss://x/ws");
        assert_eq!(
            reason(&e),
            "connecting to relay at wss://x/ws: no such host"
        );
        // A cause repeating the one before it, as the WebSocket library's
        // IO error does, is said once.
        let e = anyhow!("no native root CA certificates found")
            .context("IO error: no native root CA certificates found")
            .context("connecting to relay at wss://x/ws");
        assert_eq!(
            reason(&e),
            "connecting to relay at wss://x/ws: IO error: no native root CA certificates found \
             — install your system's CA certificates (the ca-certificates package)"
        );
    }

    #[test]
    fn upgrades_http_schemes() {
        assert_eq!(
            ws_url("http://localhost:8787").unwrap(),
            "ws://localhost:8787/ws"
        );
        assert_eq!(
            ws_url("https://relay.example.com/").unwrap(),
            "wss://relay.example.com/ws"
        );
        assert_eq!(
            ws_url("wss://relay.example.com").unwrap(),
            "wss://relay.example.com/ws"
        );
    }

    #[test]
    fn rejects_a_bare_host() {
        assert!(ws_url("relay.example.com").is_err());
    }

    #[test]
    fn builds_the_join_url() {
        assert_eq!(
            join_url("https://relay.example.com/", "quiet-ember-4417"),
            "https://relay.example.com/j/quiet-ember-4417"
        );
    }

    #[tokio::test]
    async fn draining_discards_instead_of_queueing() {
        let (tx, mut rx) = queues();
        for _ in 0..100 {
            tx.send(Frame::stream(Channel::Pty, 1, 0, b"noise".to_vec()))
                .unwrap();
        }
        drain_for(&mut rx, Duration::from_millis(30)).await;
        let left = futures_util::FutureExt::now_or_never(rx.recv());
        assert!(left.is_none(), "backoff should not leave a backlog");
    }

    const HASTE: Patience = Patience {
        answer: Duration::from_millis(400),
        take: Duration::from_millis(400),
    };

    /// `session` with whoever is listening on `port`, and how it ended.
    async fn against(
        port: u16,
        locked: &AtomicBool,
        out_rx: &mut Waiting,
        ev_tx: &UnboundedSender<RelayEvent>,
    ) -> Result<Outcome> {
        let (cipher, _) = Cipher::generate();
        let hello = Hello {
            message: Control::Hello {
                session: "s".into(),
                role: ajar_proto::Role::Host,
                locked: false,
                protocol: ajar_proto::PROTOCOL_VERSION,
                code: None,
                host_key: None,
                resume: None,
                admitted: Vec::new(),
            },
            locked,
        };
        let url = format!("ws://127.0.0.1:{port}/ws");
        let mut attempt = 0;
        let ended = session(&url, hello, &cipher, out_rx, ev_tx, &mut attempt, HASTE);
        // Long, for a machine that is slow and not stuck: one of these seals
        // 32 MiB first, in a build that is not optimised.
        tokio::time::timeout(Duration::from_secs(60), ended)
            .await
            .expect("waited for ever")
    }

    async fn listening() -> (tokio::net::TcpListener, u16) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        (listener, port)
    }

    fn control(msg: &Control) -> Message {
        let frame = Frame::json(Channel::Control, ajar_proto::TARGET_ALL, msg).unwrap();
        Message::Binary(frame.encode().into())
    }

    fn welcome() -> Control {
        Control::Welcome {
            participant_id: 1,
            participants: vec![Participant {
                id: 1,
                role: ajar_proto::Role::Host,
            }],
            host_protocol: ajar_proto::PROTOCOL_VERSION,
        }
    }

    #[tokio::test]
    async fn a_relay_that_says_nothing_is_given_up_on() {
        // It was waited for until the agent was restarted: the connection had
        // been made, so nothing was going to end it.
        let (listener, port) = listening().await;
        let _held = tokio::spawn(async move { (listener.accept().await, listener) });
        let (_out, mut out_rx) = queues();
        let (ev_tx, _events) = mpsc::unbounded_channel();
        let ended = against(port, &AtomicBool::new(false), &mut out_rx, &ev_tx).await;
        let said = ended.err().expect("answered by nobody").to_string();
        assert!(said.contains("no answer from the relay"), "{said}");
    }

    #[tokio::test]
    async fn a_relay_that_stops_reading_is_given_up_on() {
        let (listener, port) = listening().await;
        let relay = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.next().await;
            ws.send(control(&welcome())).await.unwrap();
            std::future::pending::<()>().await;
        });
        let (out_tx, mut out_rx) = queues();
        let (ev_tx, mut events) = mpsc::unbounded_channel();
        let output = tokio::spawn(async move {
            events.recv().await;
            // More than the sockets hold between them.
            let big = Frame::stream(Channel::Pty, 1, 0, vec![7u8; 32 * 1024 * 1024]);
            out_tx.send(big).unwrap();
            events.recv().await;
        });
        let ended = against(port, &AtomicBool::new(false), &mut out_rx, &ev_tx).await;
        let said = ended.err().expect("it was taken").to_string();
        assert!(said.contains("stopped taking"), "{said}");
        relay.abort();
        output.abort();
    }

    #[tokio::test]
    async fn what_happens_while_connecting_is_not_lost() {
        // The lock turned between the hello and the answer, and somebody
        // announced before the welcome: the relay was never told the first,
        // and the second ended the attempt.
        let (listener, port) = listening().await;
        let relay = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.next().await;
            let participant = Participant {
                id: 2,
                role: ajar_proto::Role::Guest,
            };
            let joined = Control::Joined { participant };
            ws.send(control(&joined)).await.unwrap();
            ws.send(control(&welcome())).await.unwrap();
            let told = ws.next().await.unwrap().unwrap().into_data();
            ws.close(None).await.unwrap();
            Frame::decode(&told).unwrap().parse_json::<Control>()
        });
        let (_out, mut out_rx) = queues();
        let (ev_tx, mut events) = mpsc::unbounded_channel();
        let ended = against(port, &AtomicBool::new(true), &mut out_rx, &ev_tx).await;
        assert!(matches!(ended, Ok(Outcome::Closed)));
        let told = relay.await.unwrap().unwrap();
        assert!(matches!(told, Control::Lock { locked: true }), "{told:?}");
        assert!(matches!(
            events.recv().await,
            Some(RelayEvent::Connected { resumed: false, .. })
        ));
        let Some(RelayEvent::Frame(then)) = events.recv().await else {
            panic!("the arrival was lost");
        };
        assert!(matches!(then.parse_json(), Ok(Control::Joined { .. })));
    }

    #[test]
    fn no_two_agents_come_back_at_the_same_moment() {
        let wait = Duration::from_secs(1);
        let waits: std::collections::BTreeSet<Duration> = (0..200).map(|_| spread(wait)).collect();
        assert!(waits.len() > 100, "{} different waits", waits.len());
        assert!(*waits.first().unwrap() >= wait / 2 && *waits.last().unwrap() <= wait);
        assert!(*waits.last().unwrap() - *waits.first().unwrap() > wait / 4);
    }

    #[test]
    fn backoff_is_bounded() {
        for attempt in [0u32, 1, 2, 31, 32, 33, 34, 35, 64, 1000, u32::MAX] {
            let d = backoff(attempt);
            assert!(d <= BACKOFF_MAX, "attempt {attempt} produced {d:?}");
        }
    }

    #[test]
    fn a_connection_back_within_half_a_minute_is_found_within_a_second() {
        let waits: Vec<u64> = (0..36).map(|a| backoff(a).as_millis() as u64).collect();
        assert_eq!(&waits[..3], &[250, 500, 1000]);
        // A second at a time for the first half minute…
        assert!(waits[2..32].iter().all(|w| *w == 1000), "{waits:?}");
        assert!(waits[..32].iter().sum::<u64>() >= 30_000);
        // …then doubling, to the most it ever waits.
        assert_eq!(&waits[32..], &[2000, 4000, 8000, 8000]);
        // A refusal that is waited out starts where the doubling does.
        assert_eq!(backoff(2 + STEADY_TRIES), Duration::from_secs(2));
    }

    /// A kick is not behind what the terminals print, and they print no more
    /// than the relay is known to have, whatever the socket says it took.
    #[tokio::test]
    async fn a_kick_goes_ahead_of_terminals_and_they_wait_for_the_relay() {
        use crate::outbound::{OnItsWay, MAX_ON_ITS_WAY};
        const FRAME: usize = 16 * 1024;
        let (listener, port) = listening().await;
        let (go, went) = tokio::sync::oneshot::channel::<()>();
        // A relay that says welcome, reads nothing for a while, and then
        // everything: what came, in order.
        let relay = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.next().await.unwrap().unwrap();
            ws.send(control(&welcome())).await.unwrap();
            went.await.unwrap();
            let mut came = Vec::new();
            let mut output = 0;
            while let Some(Ok(message)) = ws.next().await {
                if let Message::Binary(bytes) = message {
                    let frame = Frame::decode(&bytes).unwrap();
                    let size = frame.payload.len();
                    came.push((frame.channel, size));
                    output += if frame.channel == Channel::Pty {
                        size
                    } else {
                        0
                    };
                    if output >= 200 * FRAME {
                        break;
                    }
                }
            }
            came
        });

        let (out_tx, mut out_rx) = queues();
        let (ev_tx, mut events) = mpsc::unbounded_channel();
        let host = tokio::spawn(async move {
            let _ = against(port, &AtomicBool::new(false), &mut out_rx, &ev_tx).await;
        });
        assert!(matches!(
            events.recv().await,
            Some(RelayEvent::Connected { .. })
        ));
        // A terminal, printing as fast as it is let.
        let way = Arc::new(OnItsWay::default());
        let printed = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (counter, outbound) = (printed.clone(), out_tx.clone());
        std::thread::spawn(move || {
            for _ in 0..200 {
                let frame = Frame::stream(Channel::Pty, 1, 0, vec![b'y'; FRAME]);
                let _ = outbound.send_in_turn(frame, Some(way.count(FRAME)));
                counter.fetch_add(FRAME, Ordering::SeqCst);
                way.wait_for_room(|| false);
            }
        });
        tokio::time::sleep(Duration::from_millis(200)).await;
        let printed = printed.load(Ordering::SeqCst);
        assert!(printed <= MAX_ON_ITS_WAY, "{printed} printed");
        let kick = Control::Kick { participant_id: 2 };
        let kick = Frame::json(Channel::Control, ajar_proto::TARGET_ALL, &kick).unwrap();
        out_tx.send(kick).unwrap();
        go.send(()).unwrap();
        let came = tokio::time::timeout(Duration::from_secs(20), relay)
            .await
            .expect("all of it, once the relay reads")
            .unwrap();
        let ahead: usize = came
            .iter()
            .take_while(|(channel, _)| *channel != Channel::Control)
            .map(|(_, size)| size)
            .sum();
        assert!(ahead <= MAX_ON_ITS_WAY + 64 * 1024, "{ahead} bytes ahead");
        let all: usize = came.iter().map(|(_, size)| size).sum();
        assert!(all >= 200 * FRAME, "{all} bytes came");
        host.abort();
    }
}
