//! ajar-relay — routes frames between an agent and its guests.
//!
//! It holds a session map and forwards bytes. It does not know what a
//! terminal is, what a file is, or what any payload contains.

#[cfg(test)]
mod account_tests;
mod accounts;
mod auth;
mod billing;
mod http_accounts;
mod http_admin;
mod http_billing;
mod http_files;
mod outbox;
mod pad;
mod plan;
mod quota;
#[cfg(test)]
mod serving_tests;
mod session;
mod traffic;
mod usage;
#[cfg(test)]
mod wire_tests;
mod ws;

use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::{ws::WebSocketUpgrade, ConnectInfo, Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{any, get};
use axum::{Json, Router};
use clap::Parser;
use tower_http::services::{ServeDir, ServeFile};
use tracing::info;

use crate::pad::Store;
use crate::session::Registry;

/// The largest pad write this will read off the wire.
///
/// One request, not one pad. It was tied to `pad::MAX_BYTES` — twice the cap,
/// for JSON escaping, plus a margin — while a pad's every write could carry
/// the whole of it: 121 MiB at the 60 MiB cap, and a request that size costs
/// the body and the text parsed out of it at once, which took the relay to
/// 268 MB of its 512 for one 60 MB file (11 October). Since then a browser
/// sends at most 24 MiB a request — a large upload goes in several, and a
/// large file as its first part and then edits adding the rest to its end —
/// so this is 32 MiB and a margin, whatever a pad holds.
///
/// The multiplier used to be six, for the worst case where every byte is a
/// control character and becomes `\u00XX` — which is pathological, and it priced
/// every request as if it were: 151 MiB each, with nothing bounding how many
/// arrived at once. Four of them exceed the service's own `MemoryMax=512M`.
const MAX_PAD_HTTP_BODY: usize = 33 * 1024 * 1024;

/// Pad writes stored at once, and in whole bodies, what every body
/// being read off the wire may hold between them ([`PAD_BODY_BUDGET`]).
///
/// The body limit bounds one request; this bounds the sum. Without it the two
/// numbers that matter are unrelated — any limit times any concurrency is an
/// arbitrarily large amount of memory, and the ceiling that actually applies is
/// the OOM killer.
///
/// A queue rather than a refusal, because waiting a moment is invisible and
/// being told "busy" is not — though not one with no end ([`PAD_WRITE_WAIT`]).
///
/// It was a permit taken *before* the body was read, held while it arrived:
/// two uploads that sent their headers and then nothing more held both, and
/// every save behind them waited for as long as they cared to (audit B04).
/// Now a body takes room in [`PAD_BODY_BUDGET`] as its bytes arrive, so one
/// that has stopped holds only what it sent, and only for [`BODY_IDLE`]; and
/// the permit is taken once the body is in, parsed, and next to be stored,
/// which waits on nobody's network and no other save to the same account.
///
/// Two since pads went to 60 MiB (it was four at 25): the assertion below is
/// what the two numbers have to satisfy together.
///
/// Two of the largest, that is, since 13 November: the permits are
/// [`WRITE_UNIT`]s of body, and a write takes as many as its body is long —
/// a whole 33 MiB upload takes half of them, a 2 KB save one. Two writes at a
/// time, whatever their size, was also two saves a commit at most, and the
/// store commits saves that wait together as one (`pad::Store::write_shared`):
/// on a t4g.small's disk, a save each was 170 a second.
const LARGEST_WRITES_AT_ONCE: usize = 2;

/// What one write permit stands for: this much of a body being stored.
const WRITE_UNIT: usize = 1024 * 1024;

/// The write permits: [`PAD_BODY_BUDGET`] in [`WRITE_UNIT`]s — as many small
/// saves at once as that, or [`LARGEST_WRITES_AT_ONCE`] of the largest.
const WRITE_PERMITS: usize = PAD_BODY_BUDGET / WRITE_UNIT;

/// The most of them one address may have, as many small saves at once or one
/// of the largest: half, so whatever comes from one address, the rest is
/// there for everybody else. More wait, rather than being refused.
///
/// Reads had a bound of the kind and writes did not. Sixty-six edits of one
/// character to one 46 MB file, each of which copies the file, took every
/// permit from one address, and a one-byte save to somebody else's pad waited
/// twelve seconds (review of 23 December). A classroom behind one address has
/// thirty-three saves going in at a time, each a few milliseconds.
const ADDRESS_WRITE_PERMITS: usize = WRITE_PERMITS / 2;
const _: () = assert!(ADDRESS_WRITE_PERMITS >= MAX_PAD_HTTP_BODY.div_ceil(WRITE_UNIT));

/// Bytes of request bodies the relay holds at once — pad writes and kept runs,
/// arriving or being stored — taken as they arrive and given back when the
/// request is done with them: as much as [`LARGEST_WRITES_AT_ONCE`] bodies
/// of the largest size, or any number of smaller ones adding up to the same.
const PAD_BODY_BUDGET: usize = MAX_PAD_HTTP_BODY * LARGEST_WRITES_AT_ONCE;

// These two are only meaningful together, and the unit file's MemoryMax=512M is
// what they have to fit inside — along with every session, outbox and snapshot
// the relay is also holding. Raising either one alone is how a limit stops being
// one, so the product is stated here rather than left to be worked out after an
// OOM. Every body held is inside the budget until its request is done with, and
// is parsed into text no bigger than it, so bodies and text together
// are at most twice the budget: 132 MiB against 512 MiB leaves room for the
// rest of the process. What the store does with a write after that streams,
// whatever the file's size. The changes and edits a body may hold are capped
// as it is parsed (`pad::MAX_WRITES_READ`, `pad::MAX_EDITS`), so what they cost as
// structures is a few hundred kilobytes, not a multiple of the body.
const _: () = assert!(PAD_BODY_BUDGET * 2 < 256 * 1024 * 1024);

/// How long a request body may go with nothing arriving before it is refused
/// with 408 and lets go of what it held. A client that has stopped part-way
/// through an upload is not going to finish it; one on a slow network still
/// sends something every few seconds, and the page's own deadline for a
/// write is 30 seconds and more for its size.
const BODY_IDLE: std::time::Duration = std::time::Duration::from_secs(20);

/// The longest any request body may take, however it trickles in: a byte
/// every few seconds would otherwise hold its connection, and what it had
/// sent, for good. Ten minutes is a 24 MiB request — the most the page sends
/// in one — at 40 KiB a second, and the page itself waits for one at 50 KB a
/// second (`writeOnce` in pad/src/store.ts).
const BODY_LONGEST: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// How long a write waits for room — for its body's bytes in
/// [`PAD_BODY_BUDGET`], or for a permit once they are in — before it is told
/// the server is busy, which the page tries again after. A permit is held for
/// storing only, a second at most even for the largest write, so this is a
/// long queue.
const PAD_WRITE_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

/// The largest body a kept run is read from: [`pad::LAST_RUN_MAX`] of output
/// whose every byte is a control character six bytes long as JSON, and its
/// command and path. It took axum's default of 2 MB.
const MAX_RUN_HTTP_BODY: usize = 256 * 1024;
const _: () = assert!(pad::LAST_RUN_MAX * 6 + 16 * 1024 < MAX_RUN_HTTP_BODY);

/// Pad reads being streamed at once, from every caller together.
///
/// Not a memory bound — a read is streamed from its file and costs a chunk
/// buffer whatever the pad's size — but a descriptor and disk bound: each is
/// an open file and a socket, shared with every session (the unit allows
/// 65,536 since 30 October; it was systemd's 1,024). Each address is held to `quota::MAX_READS_PER_IP` of these, so
/// one slow reader cannot hold them all.
const MAX_CONCURRENT_PAD_READS: usize = 64;

/// How long data sent to a peer may sit unacknowledged — because it has
/// stopped reading — before the kernel closes the connection.
///
/// A pad read holds its slots until its last byte is sent, and nothing in the
/// response can notice a reader that has stopped: the server stops pulling the
/// body when it cannot write, so a deadline inside it never runs. A handful
/// of readers that opened large pads and stopped reading held every slot,
/// and everyone else waited ten seconds to be told the server was busy. The
/// kernel can see it — see `prepare_socket`. A minute is longer than
/// any connection that is merely slow goes without draining anything.
const STALLED_PEER: std::time::Duration = std::time::Duration::from_secs(60);

/// How long a read waits for a slot before being told the server is busy.
/// Queuing is right for a moment's contention; a queue with no end is how a
/// few slow readers turn into requests that simply never answer.
const PAD_READ_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

#[derive(Parser, Debug)]
#[command(name = "ajar-relay", version, about = "Frame relay for ajar sessions")]
struct Args {
    /// Address to listen on.
    #[arg(long, default_value = "127.0.0.1:8787")]
    bind: SocketAddr,

    /// Optional directory of built web-client assets to serve.
    #[arg(long)]
    web: Option<String>,

    /// Where durable pads live.
    ///
    /// Sessions are in-memory and a restart losing them is correct; pads have
    /// no agent to rebuild them, so they are on disk. Two lifetimes, one
    /// process, kept apart deliberately.
    ///
    /// Relative by default so a dev run and every smoke test can create it
    /// without privileges. The systemd unit passes an absolute path — an
    /// unprivileged default of `/var/lib/...` refuses to start on a laptop,
    /// which is where this is run most often.
    #[arg(long, default_value = "./ajar-pads")]
    pad_dir: String,

    // The storage limits. Each is a flag and an environment variable: the
    // unit sets none, and reads them from `/etc/ajar/limits.env` — the repo's
    // `deploy/limits.env`, which every deploy installs — and then from
    // `/etc/ajar/relay.env`, which no deploy touches, so a value there
    // overrides it. Sizes take `200MiB`, `4GiB` or a number of bytes.
    //
    // Most come twice, for the free plan and the paid one (`plan.rs`); a pad
    // is held to its owner's, an anonymous pad to the free one's. The old
    // names, before plans, are the free plan's. Each defaults to the constant
    // in its module, for both plans, so a relay given none behaves as one
    // before plans did.
    /// Bytes every pad together may occupy. Refuses new writes past it.
    ///
    /// The default suits the box this normally runs on. A smaller disk should
    /// say so — the point is to refuse before the disk is gone, and what
    /// "before" means is a property of the disk, not of this program. One for
    /// the store, whatever plans its pads are on.
    #[arg(long, env = "AJAR_PAD_STORE_BYTES", default_value_t = pad::MAX_STORE_BYTES, value_parser = size)]
    max_store_bytes: u64,

    /// Days a pad nobody owns lasts with nobody opening or writing it. An
    /// account's pads never lapse, on either plan.
    #[arg(long, env = "AJAR_PAD_LEASE_DAYS", default_value_t = pad::LEASE.as_secs() / 86_400)]
    pad_lease_days: u64,

    /// Bytes one free pad may hold.
    #[arg(long = "free-pad-max-bytes", alias = "pad-max-bytes", env = "AJAR_FREE_PAD_MAX_BYTES", default_value_t = pad::MAX_BYTES as u64, value_parser = size)]
    free_pad_max_bytes: u64,
    /// Bytes one paid pad may hold.
    #[arg(long, env = "AJAR_PAID_PAD_MAX_BYTES", default_value_t = pad::MAX_BYTES as u64, value_parser = size)]
    paid_pad_max_bytes: u64,

    /// Files one free pad may hold, at most `pad::MAX_FILES_LIMIT`.
    #[arg(long = "free-pad-max-files", alias = "pad-max-files", env = "AJAR_FREE_PAD_MAX_FILES", default_value_t = pad::MAX_FILES)]
    free_pad_max_files: usize,
    /// Files a pad may hold that is an account's on the free plan: more than
    /// one nobody owns, being a project somebody signed in to keep. The free
    /// pad's, when not set.
    #[arg(long, env = "AJAR_FREE_OWNED_PAD_MAX_FILES")]
    free_owned_pad_max_files: Option<usize>,
    /// Files one paid pad may hold, at most `pad::MAX_FILES_LIMIT`.
    #[arg(long, env = "AJAR_PAID_PAD_MAX_FILES", default_value_t = pad::MAX_FILES)]
    paid_pad_max_files: usize,

    /// Versions a free pad's history keeps.
    #[arg(long = "free-pad-versions", alias = "pad-versions", env = "AJAR_FREE_PAD_VERSIONS", default_value_t = pad::VERSIONS_KEPT)]
    free_pad_versions: usize,
    /// Versions a paid pad's history keeps.
    #[arg(long, env = "AJAR_PAID_PAD_VERSIONS", default_value_t = pad::VERSIONS_KEPT)]
    paid_pad_versions: usize,

    /// Bytes of files a free pad's versions may name between them. The newest
    /// version is kept whatever its size.
    #[arg(long = "free-pad-history-bytes", alias = "pad-history-bytes", env = "AJAR_FREE_PAD_HISTORY_BYTES", default_value_t = pad::HISTORY_BYTES, value_parser = size)]
    free_pad_history_bytes: u64,
    /// The same, for a paid pad.
    #[arg(long, env = "AJAR_PAID_PAD_HISTORY_BYTES", default_value_t = pad::HISTORY_BYTES, value_parser = size)]
    paid_pad_history_bytes: u64,

    /// Days a free pad's versions are kept.
    #[arg(long = "free-pad-version-days", alias = "pad-version-days", env = "AJAR_FREE_PAD_VERSION_DAYS", default_value_t = pad::VERSION_AGE.as_secs() / 86_400)]
    free_pad_version_days: u64,
    /// Days a paid pad's versions are kept.
    #[arg(long, env = "AJAR_PAID_PAD_VERSION_DAYS", default_value_t = pad::VERSION_AGE.as_secs() / 86_400)]
    paid_pad_version_days: u64,

    /// Bytes one address may add to the pad store per day, writing as anyone
    /// not on the paid plan.
    ///
    /// A flag for the same reason the store ceiling is one: so a check can
    /// reach it in a few requests rather than a quarter of a gigabyte.
    #[arg(long = "free-growth-per-address", alias = "pad-growth-per-address", env = "AJAR_FREE_GROWTH_PER_ADDRESS", default_value_t = quota::MAX_PAD_GROWTH_PER_IP, value_parser = size)]
    free_growth_per_address: u64,
    /// The same, for a signed-in account on the paid plan.
    #[arg(long, env = "AJAR_PAID_GROWTH_PER_ADDRESS", default_value_t = quota::MAX_PAD_GROWTH_PER_IP, value_parser = size)]
    paid_growth_per_address: u64,

    /// The accounts on the paid plan: comma-separated, each an email or
    /// `provider:id`, as `AJAR_ADMINS` is. On the box, in `/etc/ajar/relay.env`
    /// — they are people — never in the repository.
    #[arg(long, env = "AJAR_PAID_ACCOUNTS", default_value = "")]
    paid_accounts: String,

    /// What the paid plan costs, in whole rupees, for each `--paid-days`
    /// (billing.rs). Razorpay's keys are secrets, read from the environment
    /// alone; without them the price is shown and nothing can be bought.
    #[arg(long, env = "AJAR_PAID_PRICE_INR", default_value_t = 99)]
    paid_price_inr: u64,

    /// The days one payment adds to an account's paid plan.
    #[arg(long, env = "AJAR_PAID_DAYS", default_value_t = 30)]
    paid_days: u32,

    /// Read the caller's address from `X-Forwarded-For`.
    ///
    /// Only when something you control sets it. Left on with nothing in
    /// front, any caller can claim to be any address and the per-address
    /// limits become decorative.
    #[arg(long)]
    trust_forwarded_for: bool,

    /// The accounts database: who has signed in, the pads they own, and the
    /// links to them. Its sealing key is kept beside it, as `<name>.key`.
    ///
    /// Relative by default for the same reason as `--pad-dir`. Signing in also
    /// needs `AJAR_PUBLIC_ORIGIN` and a provider's client id and secret — see
    /// `auth.rs` — and without them the site works exactly as before.
    #[arg(long, default_value = "./ajar-accounts.db")]
    accounts_db: String,

    /// Where the usage counts for the operator's view are kept (usage.rs):
    /// counts only, nobody's. Beside the accounts database unless named —
    /// `accounts.db` gives `usage.db`, `ajar-accounts.db` gives
    /// `ajar-usage.db`.
    #[arg(long)]
    usage_db: Option<String>,

    /// Pads one free account may own.
    #[arg(long = "free-account-max-pads", alias = "account-max-pads", env = "AJAR_FREE_ACCOUNT_MAX_PADS", default_value_t = accounts::MAX_PADS_PER_ACCOUNT)]
    free_account_max_pads: usize,
    /// Pads one paid account may own.
    #[arg(long, env = "AJAR_PAID_ACCOUNT_MAX_PADS", default_value_t = accounts::MAX_PADS_PER_ACCOUNT)]
    paid_account_max_pads: usize,

    /// Bytes one free account's pads may hold together.
    #[arg(long = "free-account-max-bytes", alias = "account-max-bytes", env = "AJAR_FREE_ACCOUNT_MAX_BYTES", default_value_t = accounts::MAX_BYTES_PER_ACCOUNT, value_parser = size)]
    free_account_max_bytes: u64,
    /// Bytes one paid account's pads may hold together.
    #[arg(long, env = "AJAR_PAID_ACCOUNT_MAX_BYTES", default_value_t = accounts::MAX_BYTES_PER_ACCOUNT, value_parser = size)]
    paid_account_max_bytes: u64,

    /// Pads one free account may give a name of its choosing.
    #[arg(long = "free-account-max-named", alias = "account-max-named", env = "AJAR_FREE_ACCOUNT_MAX_NAMED", default_value_t = accounts::MAX_NAMED_PER_ACCOUNT)]
    free_account_max_named: usize,
    /// Pads one paid account may give a name of its choosing.
    #[arg(long, env = "AJAR_PAID_ACCOUNT_MAX_NAMED", default_value_t = accounts::MAX_NAMED_PER_ACCOUNT)]
    paid_account_max_named: usize,

    /// Write every pad out as one JSON document each, the way the store kept
    /// them before October 2026, into this directory, and exit. The way back:
    /// what a relay from before the change reads.
    #[arg(long, value_name = "DIR")]
    export_pads: Option<String>,
}

/// Locks by whatever they are for: an account, a pad, an address.
type Shared<K, V> = Arc<parking_lot::Mutex<std::collections::HashMap<K, Arc<V>>>>;

/// The one for `key`, made if there is none. Those nobody holds or waits on
/// are let go as there come to be many, and hourly ([`unshare`]): every
/// account that had ever written kept one until the relay restarted.
fn shared<K: Eq + std::hash::Hash, V>(
    all: &Shared<K, V>,
    key: K,
    make: impl FnOnce() -> V,
) -> Arc<V> {
    let mut all = all.lock();
    if all.len() >= 1024 && all.len().is_power_of_two() {
        all.retain(|_, one| Arc::strong_count(one) > 1);
    }
    all.entry(key).or_insert_with(|| Arc::new(make())).clone()
}

fn unshare<K: Eq + std::hash::Hash, V>(all: &Shared<K, V>) {
    all.lock().retain(|_, one| Arc::strong_count(one) > 1);
}

#[derive(Clone)]
struct AppState {
    registry: Arc<Registry>,
    quota: Arc<quota::Quota>,
    pads: Arc<Store>,
    /// Bounds how much of the pad writes' bodies is parsed and stored at
    /// once. See [`WRITE_PERMITS`].
    writing: Arc<tokio::sync::Semaphore>,
    /// Bytes of request bodies held at once, one permit a byte. See
    /// [`PAD_BODY_BUDGET`].
    receiving: Arc<tokio::sync::Semaphore>,
    /// [`BODY_IDLE`], as a field so a test can reach it in a moment.
    body_idle: std::time::Duration,
    /// Bounds how many pads are being streamed out at once. See
    /// [`MAX_CONCURRENT_PAD_READS`].
    reading: Arc<tokio::sync::Semaphore>,
    /// What each address has added to the pad store today.
    growth: Arc<quota::Growth>,
    trust_forwarded: bool,
    accounts: Arc<accounts::Accounts>,
    auth: Arc<auth::Auth>,
    /// One write at a time per account, so the room an account has left is
    /// read and spent as one step. Without it, writes in parallel each saw
    /// the same room and together went past it.
    account_writes: Shared<i64, tokio::sync::Mutex<()>>,
    /// And one edit at a time to a file, by its pad and its path, of a pad
    /// nobody owns. An edit is checked against what is stored and then copies
    /// the whole file, so of many sent at once against one version each made
    /// its copy before all but the first were refused as stale: one after
    /// another, the rest are refused uncopied. Only the same file's, where
    /// one alone can win: a class saving a file each in one pad goes in
    /// together, in one commit (`pad::Store::write_shared`).
    file_edits: Shared<(String, String), tokio::sync::Mutex<()>>,
    /// Each address's [`ADDRESS_WRITE_PERMITS`].
    writing_from: Shared<std::net::IpAddr, tokio::sync::Semaphore>,
    /// The names each address has asked after (quota.rs).
    names: Arc<quota::Names>,
    /// Shared by the saves to pads nobody owns, and held alone by an account
    /// taking a name of its choosing: a save let in while the name was
    /// nobody's is in the store before the name is looked for there, or finds
    /// it somebody's.
    claims: Arc<tokio::sync::RwLock<()>>,
    /// When the relay started, for the operator's view.
    started: std::time::Instant,
    /// How the pad is used, counted as it happens: counts only (usage.rs).
    usage: Arc<usage::Usage>,
    /// Paying for the paid plan (billing.rs).
    billing: Arc<billing::Billing>,
    /// Requests a second and how long they took, for the operator (traffic.rs).
    traffic: Arc<traffic::Traffic>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "ajar_relay=info".into()),
        )
        .init();

    let args = Args::parse();
    let limits = pad_limits(&args);
    // Refused at the start, by name, rather than met as odd refusals later.
    let owned = owned_pad_limits(&args, &limits);
    for (plan, l) in [
        ("free", limits.free),
        ("free plan's, for an account's pad:", owned),
        ("paid", limits.paid),
    ] {
        if let Some(problem) = l.problem() {
            anyhow::bail!("the {plan} plan's pad limits will not do: {problem}");
        }
    }
    let paid = plan::PaidList::parse(&args.paid_accounts);
    let price = billing::Price::inr(args.paid_price_inr, args.paid_days);
    if let Some(problem) = price.problem() {
        anyhow::bail!("{problem}");
    }
    info!(
        "storage: {} MB in all, an unowned pad lasting {} days; {} accounts on the paid plan",
        args.max_store_bytes / (1024 * 1024),
        args.pad_lease_days,
        paid.len(),
    );
    for (plan, l, growth, account) in [
        (
            "free",
            limits.free,
            args.free_growth_per_address,
            account_limits(&args).free,
        ),
        (
            "paid",
            limits.paid,
            args.paid_growth_per_address,
            account_limits(&args).paid,
        ),
    ] {
        info!(
            "{plan} plan: {} MB and {} files a pad; {} versions, {} MB, {} days of history; {} MB a day an address; an account {} pads, {} MB, {} named",
            l.bytes / (1024 * 1024),
            l.files,
            l.versions,
            l.history_bytes / (1024 * 1024),
            l.version_age.as_secs() / 86_400,
            growth / (1024 * 1024),
            account.pads,
            account.bytes / (1024 * 1024),
            account.named,
        );
    }
    let pads = Arc::new(
        Store::open(&args.pad_dir, limits.free)
            .map_err(|e| anyhow::anyhow!("cannot open the pad directory {}: {e}", args.pad_dir))?
            .with_owned(owned)
            .with_paid(limits.paid),
    );
    if let Some(out) = &args.export_pads {
        let n = pads
            .export_legacy(std::path::Path::new(out))
            .map_err(|e| anyhow::anyhow!("exporting the pads failed: {}", e.message()))?;
        info!("wrote {n} pads to {out}, one document each");
        return Ok(());
    }
    // Both numbers, because the interesting one is the gap. A relay that starts
    // already near its ceiling is a thing to know at boot rather than from the
    // first refused write.
    info!(
        "pads stored in {} — holding {} MB of {} MB",
        args.pad_dir,
        pads.used() / (1024 * 1024),
        args.max_store_bytes / (1024 * 1024),
    );

    let accounts = Arc::new(
        accounts::Accounts::open(std::path::Path::new(&args.accounts_db))
            .map_err(|e| {
                anyhow::anyhow!(
                    "cannot open the accounts database {}: {e}",
                    args.accounts_db
                )
            })?
            .with_limits(account_limits(&args))
            .with_paid(paid),
    );
    // An owned pad lasts as long as its account: none of them lapses. Not
    // starting is better than starting without knowing which those are, when
    // the hourly sweep would treat every one of them as anonymous.
    let owned = accounts.owned_names().map_err(|e| {
        anyhow::anyhow!(
            "cannot read which pads are owned from {}: {}",
            args.accounts_db,
            e.message()
        )
    })?;
    for name in owned {
        pads.pin(&name);
    }
    let auth = Arc::new(auth::Auth::from_env());
    info!(
        "accounts in {} — sign-in offered with {:?}",
        args.accounts_db,
        auth.offered()
    );
    let billing = Arc::new(billing::Billing {
        razorpay: billing::Razorpay::from_env(),
        price,
        origin: auth.origin.clone(),
    });
    match &billing.razorpay {
        Some(r) if billing.available() => info!(
            "payments: Razorpay{}, ₹{} for {} days; its webhook {}",
            if r.test_mode() { " in test mode" } else { "" },
            price.amount / 100,
            price.days,
            if r.webhooks() { "taken" } else { "not set up" },
        ),
        Some(_) => tracing::warn!("payments: Razorpay's keys are set, but no AJAR_PUBLIC_ORIGIN to send payers back to; off"),
        None => info!("payments: not set up (no Razorpay keys)"),
    }
    let usage_db = args.usage_db.clone().unwrap_or_else(|| {
        let accounts = std::path::Path::new(&args.accounts_db);
        let file = accounts
            .file_name()
            .and_then(|f| f.to_str())
            .filter(|f| f.contains("accounts"))
            .map_or_else(
                || "usage.db".to_string(),
                |f| f.replace("accounts", "usage"),
            );
        accounts.with_file_name(file).to_string_lossy().into_owned()
    });
    let usage = Arc::new(
        usage::Usage::open(std::path::Path::new(&usage_db))
            .map_err(|e| anyhow::anyhow!("cannot open the usage database {usage_db}: {e}"))?,
    );
    info!("usage counted in {usage_db}");

    let state = AppState {
        registry: Arc::new(Registry::new()),
        quota: Arc::new(quota::Quota::new()),
        pads: pads.clone(),
        writing: Arc::new(tokio::sync::Semaphore::new(WRITE_PERMITS)),
        receiving: Arc::new(tokio::sync::Semaphore::new(PAD_BODY_BUDGET)),
        body_idle: BODY_IDLE,
        reading: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_PAD_READS)),
        growth: Arc::new(
            quota::Growth::new(args.free_growth_per_address)
                .with_paid(args.paid_growth_per_address),
        ),
        trust_forwarded: args.trust_forwarded_for,
        accounts,
        auth,
        account_writes: Default::default(),
        file_edits: Default::default(),
        writing_from: Default::default(),
        names: Default::default(),
        claims: Default::default(),
        started: std::time::Instant::now(),
        usage: usage.clone(),
        billing,
        traffic: Default::default(),
    };

    // How many are in pads and sessions, every 30 seconds, kept as the most in
    // each five minutes (usage.rs) — a 30-second look misses less of a busy
    // minute than a five-minute one would. And at the turn of each hour, what
    // is past keeping goes: within a minute of midnight, the day's hashes of
    // its pads and their key.
    {
        let registry = state.registry.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(30));
            let mut pruned_hour = -1;
            loop {
                tick.tick().await;
                let census = registry.census();
                let usage = usage.clone();
                let now = usage::now();
                let prune = now / 3600 != pruned_hour;
                pruned_hour = now / 3600;
                let done = tokio::task::spawn_blocking(move || -> rusqlite::Result<()> {
                    let people = (census.pad_people + census.session_people) as i64;
                    usage.sample(people, census.pad_rooms as i64, census.sessions as i64, now)?;
                    if prune {
                        usage.prune(now)?;
                    }
                    Ok(())
                })
                .await;
                if let Ok(Err(e)) = done {
                    tracing::warn!("keeping the usage counts failed: {e}");
                }
            }
        });
    }

    // The addresses that asked for a pad or wrote to one, once their asking and
    // writing is over: the relay keeps no list of who came.
    {
        let state = state.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(3600));
            loop {
                tick.tick().await;
                state.names.forget(std::time::Instant::now());
                unshare(&state.writing_from);
                unshare(&state.file_edits);
                unshare(&state.account_writes);
            }
        });
    }

    // Pads past their lease. Hourly rather than every few seconds: a lease is
    // ninety days, and nothing goes wrong if a dead pad lingers an extra hour.
    // Reads check the lease too, so nobody is ever served an expired one.
    // Blocking work — it reads every pad — so off the workers that carry
    // people's keystrokes.
    {
        let pads = pads.clone();
        let days = args.pad_lease_days;
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(3600));
            loop {
                tick.tick().await;
                let pads = pads.clone();
                let Ok(expired) = tokio::task::spawn_blocking(move || pads.sweep()).await else {
                    continue;
                };
                for name in expired {
                    info!(pad = %name, "expired after {days} days untouched; the name is free again");
                }
            }
        });
    }

    // And hourly too: what accounts left behind (`http_accounts::tidy`),
    // addresses whose day is over, and payments Razorpay has not told us the
    // end of, asked after whether or not whoever began one comes back.
    {
        let state = state.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(3600));
            loop {
                tick.tick().await;
                let now = std::time::Instant::now();
                state.quota.forget_idle(now);
                state.growth.forget_closed(now);
                let (accounts, pads) = (state.accounts.clone(), state.pads.clone());
                let _ = tokio::task::spawn_blocking(move || http_accounts::tidy(&accounts, &pads))
                    .await;
                http_billing::ask_after_unfinished(&state).await;
            }
        });
    }

    // Sessions whose host never came back are swept here. Without this a
    // dropped agent would hold its link forever.
    {
        let registry = state.registry.clone();
        tokio::spawn(async move {
            let notice = ajar_proto::Frame::json(
                ajar_proto::Channel::Control,
                ajar_proto::TARGET_ALL,
                &ajar_proto::Control::Closed {
                    reason: "the host did not come back".into(),
                },
            )
            .map(|f| f.encode())
            .unwrap_or_default();

            let mut tick = tokio::time::interval(std::time::Duration::from_secs(5));
            loop {
                tick.tick().await;
                for id in registry.reap(session::HOST_GRACE, &notice) {
                    info!(session = %id, "reaped after grace expired");
                }
            }
        });
    }

    let app = router(state, args.web.as_deref());
    if let Some(dir) = args.web.as_deref() {
        info!("serving web client from {dir}");
    }

    use axum::serve::ListenerExt;
    let listener = tokio::net::TcpListener::bind(args.bind)
        .await?
        .tap_io(|tcp| prepare_socket(tcp, STALLED_PEER));
    info!("relay listening on {}", args.bind);
    // `into_make_service_with_connect_info` so the quota can see who is
    // calling. Behind a proxy every connection is the proxy, which is why
    // `--trust-forwarded-for` exists.
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await?;
    Ok(())
}

/// Each plan's pad limits, from the flags or the environment. The store's
/// ceiling and the lease are the same in both, being the store's.
fn pad_limits(args: &Args) -> plan::Tiered<pad::Limits> {
    let days = |n: u64| std::time::Duration::from_secs(n.saturating_mul(86_400));
    let store = pad::Limits {
        store_bytes: args.max_store_bytes,
        lease: days(args.pad_lease_days),
        ..pad::Limits::default()
    };
    plan::Tiered {
        free: pad::Limits {
            bytes: args.free_pad_max_bytes,
            files: args.free_pad_max_files,
            versions: args.free_pad_versions,
            history_bytes: args.free_pad_history_bytes,
            version_age: days(args.free_pad_version_days),
            ..store
        },
        paid: pad::Limits {
            bytes: args.paid_pad_max_bytes,
            files: args.paid_pad_max_files,
            versions: args.paid_pad_versions,
            history_bytes: args.paid_pad_history_bytes,
            version_age: days(args.paid_pad_version_days),
            ..store
        },
    }
}

/// What a pad is held to that is an account's on the free plan: the free
/// plan's, but for its files.
fn owned_pad_limits(args: &Args, limits: &plan::Tiered<pad::Limits>) -> pad::Limits {
    pad::Limits {
        files: args.free_owned_pad_max_files.unwrap_or(limits.free.files),
        ..limits.free
    }
}

/// Each plan's account limits, from the flags or the environment.
fn account_limits(args: &Args) -> plan::Tiered<accounts::Limits> {
    plan::Tiered {
        free: accounts::Limits {
            pads: args.free_account_max_pads,
            bytes: args.free_account_max_bytes,
            named: args.free_account_max_named,
        },
        paid: accounts::Limits {
            pads: args.paid_account_max_pads,
            bytes: args.paid_account_max_bytes,
            named: args.paid_account_max_named,
        },
    }
}

/// A size as a flag or the environment gives it: `200MiB`, `4GiB`, `512 KB` or a
/// number of bytes. Binary and decimal units both, as they are written; a
/// bare `M` or `G` is binary, as a disk's free space is said.
fn size(text: &str) -> Result<u64, String> {
    let t = text.trim().replace('_', "");
    let at = t.find(|c: char| !c.is_ascii_digit()).unwrap_or(t.len());
    let (number, unit) = t.split_at(at);
    let n: u64 = number
        .parse()
        .map_err(|_| format!("{text:?} is not a size: give 200MiB, 4GiB or a number of bytes"))?;
    let times: u64 = match unit.trim().to_ascii_lowercase().as_str() {
        "" | "b" => 1,
        "k" | "kib" => 1 << 10,
        "m" | "mib" => 1 << 20,
        "g" | "gib" => 1 << 30,
        "kb" => 1_000,
        "mb" => 1_000_000,
        "gb" => 1_000_000_000,
        _ => {
            return Err(format!(
                "{text:?}: the unit is not one of B, KiB, MiB, GiB, KB, MB, GB"
            ))
        }
    };
    n.checked_mul(times)
        .ok_or_else(|| format!("{text:?} is too large"))
}

/// What this relay holds pads, accounts and addresses to: the numbers its
/// refusals come from, for the page to check against before it sends and to
/// say in words — a zip too big to import, a download too big to keep. Not a
/// secret; the documentation says them too.
///
/// The caller's own, on their plan (`plan.rs`); with `?pad=<name>`, that
/// pad's, which are its owner's plan's — and, on the free plan, more files
/// when it has an owner at all (`plan::Tier`); and both plans' as `plans`,
/// for saying what paying would give, each with `own_pad`, what a pad of an
/// account on it holds.
async fn limits(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let named = query
        .get("pad")
        .map(String::as_str)
        .filter(|name| pad::check_name(name).is_ok());
    let (mine, pad) = plans(&state, &headers, named).await;
    let of = |plan: plan::Plan| {
        serde_json::json!({
            "pad": state.pads.limits_of(match plan {
                plan::Plan::Free => plan::Tier::Open,
                plan::Plan::Paid => plan::Tier::Paid,
            }),
            "own_pad": state.pads.limits_of(plan::Tier::of(Some(plan))),
            "account": state.accounts.limits_of(plan),
            "address": { "growth_per_day": state.growth.allowance(plan) },
        })
    };
    Json(serde_json::json!({
        "plan": mine,
        "pad": state.pads.limits_of(pad),
        "pad_plan": pad.plan(),
        "account": state.accounts.limits_of(mine),
        "address": { "growth_per_day": state.growth.allowance(mine) },
        "plans": { "free": of(plan::Plan::Free), "paid": of(plan::Plan::Paid) },
    }))
}

/// The plan of whoever is calling: their account's, or free when nobody is
/// signed in.
async fn caller_plan(state: &AppState, headers: &axum::http::HeaderMap) -> plan::Plan {
    // Nobody signed in is on the free plan, with nothing to look up.
    if http_accounts::session_token(state, headers).is_none() {
        return plan::Plan::Free;
    }
    http_accounts::as_caller(state, headers, |accounts, user| {
        user.map_or(plan::Plan::Free, |u| accounts.plan_of(u.id))
    })
    .await
}

/// The plan of a pad's owner, which is the pad's: free for a pad nobody owns.
async fn owner_plan(state: &AppState, owner: Option<i64>) -> plan::Plan {
    match owner {
        Some(owner) => {
            let accounts = state.accounts.clone();
            http_accounts::blocking(move || accounts.plan_of(owner)).await
        }
        None => plan::Plan::Free,
    }
}

/// A pad's tier, looked up by name. Nobody's when its owner cannot be found
/// out, which is the strictest — and for a caller who may not open the pad,
/// who is told nothing of whose it is.
async fn pad_plan(state: &AppState, headers: &axum::http::HeaderMap, name: &str) -> plan::Tier {
    plans(state, headers, Some(name)).await.1
}

/// The caller's plan, and a pad's tier when one is named — its owner's,
/// nobody's when the caller may not open it; with none named, that of a pad
/// the caller would make — with one session lookup and one trip to the
/// blocking pool for both.
async fn plans(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    pad: Option<&str>,
) -> (plan::Plan, plan::Tier) {
    let code = headers
        .get("x-pad-code")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    if pad.is_none() && http_accounts::session_token(state, headers).is_none() {
        return (plan::Plan::Free, plan::Tier::Open);
    }
    let pad = pad.map(str::to_string);
    http_accounts::as_caller(state, headers, move |accounts, user| {
        let mine = user
            .as_ref()
            .map_or(plan::Plan::Free, |u| accounts.plan_of(u.id));
        let theirs = match pad {
            Some(pad) => match accounts.access(&pad, user.map(|u| u.id), code.as_deref()) {
                Ok(access) if access.role > accounts::Role::None => {
                    plan::Tier::of(access.owner.map(|owner| accounts.plan_of(owner)))
                }
                _ => plan::Tier::Open,
            },
            None => plan::Tier::of(user.as_ref().map(|_| mine)),
        };
        (mine, theirs)
    })
    .await
}

/// Every route the relay answers, and the web client's files behind them when
/// it serves one. Apart from `main` so the tests can serve exactly this.
fn router(state: AppState, web: Option<&str>) -> Router {
    let mut app = Router::new()
        .route("/ws", get(upgrade))
        .route("/healthz", get(health))
        .route("/api/limits", get(limits))
        .route("/install.sh", get(install_script))
        .route("/run.sh", get(run_script))
        // A write's body is read by `receive`, which keeps to
        // `MAX_PAD_HTTP_BODY` itself: no extractor reads it, so a
        // `DefaultBodyLimit` here would limit nothing.
        .route("/api/pad/{name}", get(read_pad).put(write_pad))
        .route("/api/unfurl/{name}", get(unfurl))
        .route("/api/pad/{name}/history", get(history).post(keep_version))
        .route("/api/pad/{name}/history/{id}", get(version))
        // Read by `receive`, which keeps to `MAX_RUN_HTTP_BODY`; the
        // default limit is for extractors, and none reads this body.
        .route("/api/pad/{name}/run", get(last_run).put(keep_last_run))
        .merge(http_accounts::routes())
        .merge(http_admin::routes())
        .merge(http_billing::routes())
        .merge(http_files::routes())
        .merge(usage::routes())
        // A path under /api/ that names nothing is not found. It fell
        // through to the web client and answered 200 with its index.html,
        // which a script reads as success and a browser shows as a page.
        // The more specific routes above win; this is what is left.
        // The API's own guide, for whoever asks what is here: a program, as
        // likely as not (http_files.rs).
        .route("/api", get(http_files::guide).fallback(no_such_route))
        .route("/api/", get(http_files::guide).fallback(no_such_route))
        .route("/api/{*rest}", any(no_such_route))
        // Every request above, counted for the operator's view as it is
        // answered (traffic.rs). The web client's files below are not.
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            traffic::track,
        ))
        // No CORS layer, so no other origin may call this API from a page.
        // None needs to: the pad is served from the origin it calls, and in
        // development through Vite's proxy (pad/vite.config.ts); the session
        // client speaks only over the socket, which CORS does not govern;
        // and the checks and agents are programs, which it does not bind.
        // `CorsLayer::permissive()` was here, and told every site it might
        // read any answer and send any header — `X-Pad-Code` among them.
        .with_state(state);

    // In development the client is served by Vite; in a release build we can
    // hand out the compiled assets from the same process. Compressed, where
    // the build left a copy beside the file (`pad/scripts/compress-static.mjs`
    // on web/dist, as deploy.sh runs it): brotli at its best is a quarter
    // smaller than what a front compresses on the way through, and a relay
    // with no front sent them whole — four megabytes for the editor.
    if let Some(dir) = web {
        let index = ServeFile::new(format!("{dir}/index.html"))
            .precompressed_br()
            .precompressed_gzip();
        let files = ServeDir::new(dir)
            .precompressed_br()
            .precompressed_gzip()
            .fallback(index);
        app = app.fallback_service(
            Router::new()
                .fallback_service(files)
                .layer(axum::middleware::from_fn(keep_page_files)),
        );
    }
    app
}

/// What a browser may keep of the web client's files.
///
/// The build names everything under `/assets/` for what is in it, so a file
/// there never changes and never needs asking for again: kept for a year. The
/// page itself, and anything else, is asked about each time — it is what
/// names the assets, and a deploy has to reach a browser that was here
/// yesterday.
///
/// Until 20 November nothing was said, and a browser guessed: every file was
/// asked about again on every visit — thirteen requests to open a link a
/// second time, each a round trip to be told nothing had changed.
///
/// A path under `/assets/` that names no file is answered with the page, as
/// any unknown path is. That is not kept: a browser that asked for a script a
/// deploy has since removed must not hold the page in its place for a year.
///
/// And with the page, [`PAGE_POLICY`].
async fn keep_page_files(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::http::header::{HeaderValue, CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE};
    let named_for_its_contents = request.uri().path().starts_with("/assets/");
    let mut response = next.run(request).await;
    if response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED {
        let page = response
            .headers()
            .get(CONTENT_TYPE)
            .is_some_and(|t| t.as_bytes().starts_with(b"text/html"));
        let keep = if named_for_its_contents && !page {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static(keep));
        if page {
            response.headers_mut().insert(
                CONTENT_SECURITY_POLICY,
                HeaderValue::from_static(PAGE_POLICY),
            );
        }
    }
    response
}

/// What the web client's page may do: run its own scripts and no others.
///
/// Only production's front said so (`deploy/nginx/ajar-headers.conf`), so a
/// relay somebody runs themselves, which this is for, had nothing behind the
/// page's own care with what a host and its guests send it. That front takes
/// this one off and sends its own, which names its socket: a relay does not
/// know the name it is reached by, and Safari's `'self'` has not always meant
/// a socket to the page's own host, so any is allowed here.
const PAGE_POLICY: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; \
     style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; \
     connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'";

/// How long a readiness check waits for the databases to answer.
const READY_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(serde::Deserialize)]
struct HealthQuery {
    deep: Option<String>,
}

/// `ok`, from a process that is up: what the checks wait for, and what it
/// always said. The deploy waits for `?deep=1`.
///
/// With `?deep=1`, whether the pad can be used: the accounts database and
/// the pad store's each asked for a row of the table every request reads,
/// within [`READY_WAIT`] — 503 and which did not answer, and why, if either
/// did not. Plain `/healthz` said `ok` from a relay whose every pad request
/// was failing (audit B12); it still does, as liveness, and stays as cheap
/// as it was. A query string rather than a route of its own, so it takes
/// no name a pad could have.
async fn health(
    axum::extract::Query(query): axum::extract::Query<HealthQuery>,
    State(state): State<AppState>,
) -> axum::response::Response {
    if query.deep.is_none() {
        return "ok".into_response();
    }
    let (accounts, pads) = (state.accounts.clone(), state.pads.clone());
    let asked = tokio::task::spawn_blocking(move || {
        let mut wrong = Vec::new();
        if let Err(e) = accounts.ping() {
            wrong.push(format!("the accounts database: {}", e.message()));
        }
        if let Err(e) = pads.ping() {
            wrong.push(format!("the pad store: {}", e.message()));
        }
        wrong
    });
    let wrong = match tokio::time::timeout(READY_WAIT, asked).await {
        Ok(Ok(wrong)) => wrong,
        Ok(Err(_)) => vec!["the check itself failed".to_string()],
        Err(_) => vec![format!(
            "the databases did not answer within {} seconds",
            READY_WAIT.as_secs()
        )],
    };
    if wrong.is_empty() {
        "ready".into_response()
    } else {
        tracing::error!(reasons = %wrong.join("; "), "not ready");
        (
            StatusCode::SERVICE_UNAVAILABLE,
            format!("not ready: {}", wrong.join("; ")),
        )
            .into_response()
    }
}

/// What a path under `/api/` that names nothing says — and what the
/// operator's view says to anyone who is not one.
const NO_SUCH_ROUTE: &str = "no such API route";

async fn no_such_route() -> (StatusCode, &'static str) {
    (StatusCode::NOT_FOUND, NO_SUCH_ROUTE)
}

/// Every accepted connection: sent without Nagle's delay, and closed by the
/// kernel once its peer has stopped reading.
///
/// `TCP_USER_TIMEOUT` bounds how long sent data may stay unacknowledged *or*
/// unsent behind a zero window — a reader that has stopped. Closing the
/// socket ends whatever was being streamed to it, and with it the slots it
/// held. Linux only; elsewhere the relay is a development build.
fn prepare_socket(tcp: &tokio::net::TcpStream, after: std::time::Duration) {
    // No Nagle: a pad read goes out as many small writes — its fields,
    // then each file's parts around its blob — and with Nagle on the second
    // waits for the first one's ACK, which Linux delays 40 ms: every read on a
    // connection used before took 40 ms however small the pad, and Caddy
    // reuses its connections to the relay (measured 30 October,
    // docs/dev/scaling.md). Frames to a socket go out at once for the same
    // reason.
    if let Err(e) = tcp.set_nodelay(true) {
        tracing::warn!("could not set TCP_NODELAY: {e}");
    }
    #[cfg(target_os = "linux")]
    if let Err(e) = socket2::SockRef::from(tcp).set_tcp_user_timeout(Some(after)) {
        tracing::warn!("could not set TCP_USER_TIMEOUT: {e}");
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (tcp, after);
}

/// What the browser gets when it opens a name.
///
/// A name nobody holds is not an error — it is the normal way a pad begins,
/// and answering 404 would put a red line in the console every time somebody
/// started something. `exists` carries that instead.
#[derive(serde::Serialize)]
struct PadBody {
    exists: bool,
    access: http_accounts::AccessView,
    seq: u64,
    files: std::collections::BTreeMap<String, pad::File>,
    /// The reader has the pad at `seq` already (`x-pad-seq`), and `files`
    /// is empty for that reason, not because the pad is.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    unchanged: bool,
}

#[derive(serde::Deserialize)]
struct WriteBody {
    /// Kept to what a request may hold as they are read, so a body of
    /// millions costs no more than the most there may be: see `pad::writes`.
    #[serde(deserialize_with = "pad::writes")]
    writes: Vec<pad::Write>,
}

#[derive(serde::Serialize)]
struct Wrote {
    seq: u64,
    /// Each written file's hash, to send edits against next time.
    hashes: std::collections::BTreeMap<String, String>,
}

fn refuse(e: pad::Error) -> (StatusCode, String) {
    // The server's fault: what it was goes in the journal, where a disk that
    // is failing has to show, and not to whoever asked, who was told of blobs
    // and database errors, and that the relay "could not store that" when
    // they were reading.
    if let pad::Error::Io(why) = &e {
        tracing::error!(error = %why, "the pad store failed a request");
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            "the server could not read or save this pad just now — try again in a moment".into(),
        );
    }
    let code = match e {
        pad::Error::TooBig { .. }
        | pad::Error::TooManyFiles(_)
        | pad::Error::TooManyWrites(_)
        | pad::Error::TooManyEdits => StatusCode::PAYLOAD_TOO_LARGE,
        // Not the request's fault and worth retrying, which is what this status
        // means and what PAYLOAD_TOO_LARGE would wrongly deny.
        pad::Error::StoreFull | pad::Error::OverRoom => StatusCode::INSUFFICIENT_STORAGE,
        // The caller's own daily allowance: theirs to wait out, not the server's
        // fault, and retryable later — which is what 429 says.
        pad::Error::OverAllowance => StatusCode::TOO_MANY_REQUESTS,
        // Edits against a version the store no longer holds: the browser sends
        // the whole file instead.
        pad::Error::Stale => StatusCode::CONFLICT,
        _ => StatusCode::BAD_REQUEST,
    };
    (code, e.message())
}

/// What a read holds while it is sent: the address's read slot and one of
/// the global permits. See [`admit_read`].
type ReadHeld = (quota::Claim, tokio::sync::OwnedSemaphorePermit);

/// Let a read in, or say why not: one of the caller's
/// [`quota::MAX_READS_PER_IP`] slots, then one of the
/// [`MAX_CONCURRENT_PAD_READS`] permits, waiting at most [`PAD_READ_WAIT`]
/// for it. What it returns has to last until the response's last byte is
/// sent — see [`stream_json`].
async fn admit_read(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    peer: SocketAddr,
) -> Result<ReadHeld, (StatusCode, &'static str)> {
    let caller = caller_ip(headers, peer.ip(), state.trust_forwarded);
    let Ok(slot) = state
        .quota
        .claim(caller, std::time::Instant::now(), quota::Kind::Read)
    else {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            "too many pads being read from this address at once — try again in a moment",
        ));
    };
    let Ok(Ok(permit)) =
        tokio::time::timeout(PAD_READ_WAIT, state.reading.clone().acquire_owned()).await
    else {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "the server is busy sending other pads — try again in a moment",
        ));
    };
    Ok((slot, permit))
}

/// Whether a caller may be told of the pad at `name`: always, when they hold
/// more of it than its name — it is theirs, or they were given a link — and
/// otherwise unless their address has been trying names ([`quota::Names`]).
fn may_be_told(
    names: &quota::Names,
    caller: std::net::IpAddr,
    name: &str,
    access: &accounts::Access,
) -> bool {
    access.role == accounts::Role::Owner
        || access.link_role.is_some()
        || names.may_ask(caller, name, std::time::Instant::now())
}

/// What an address is told that has been.
const TOO_MANY_NAMES: (StatusCode, &str) = (
    StatusCode::TOO_MANY_REQUESTS,
    "too many pads that do not exist were asked for from this address — wait a minute and try again",
);

/// What a caller may do with a pad ([`http_accounts::access`]), for a request
/// that would tell them whether there is one: refused past the names an
/// address may try, and counted among them when there is none. A read of the
/// whole pad does the same as it opens it ([`read_pad`]).
async fn look_up(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    caller: std::net::IpAddr,
    name: &str,
) -> Result<accounts::Access, (StatusCode, &'static str)> {
    let code = headers
        .get("x-pad-code")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let (pads, names, pad) = (state.pads.clone(), state.names.clone(), name.to_string());
    let looked = http_accounts::as_caller(state, headers, move |accounts, user| {
        let access = accounts.access(&pad, user.map(|u| u.id), code.as_deref())?;
        if !may_be_told(&names, caller, &pad, &access) {
            return Ok(None);
        }
        // Not a name a pad may have: refused by the store, and told nothing.
        if let Ok(there) = pads.exists(&pad) {
            let found = there || access.owner.is_some();
            names.told(caller, &pad, std::time::Instant::now(), found);
        }
        Ok::<_, accounts::AccountError>(Some(access))
    })
    .await;
    match looked {
        Ok(Some(access)) => Ok(access),
        Ok(None) => Err(TOO_MANY_NAMES),
        Err(e) => {
            tracing::error!(pad = %name, error = %e.message(), "could not look up who may open a pad; refused");
            Err(http_accounts::UNCHECKED)
        }
    }
}

/// What a pad read found, past who may read it.
enum Looked {
    /// From an address that has tried too many names.
    TooMany,
    /// Not theirs to read; the access says why.
    Refused,
    /// What the page has is the pad still, at this sequence.
    Unchanged(u64),
    Opened(Result<Option<pad::Opened>, pad::Error>),
}

async fn read_pad(
    Path(name): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
) -> axum::response::Response {
    let held = match admit_read(&state, &headers, peer).await {
        Ok(held) => held,
        Err(refused) => return refused.into_response(),
    };

    // A page opening the pad, rather than reading it again — after a save
    // elsewhere, a reconnect, a change of access — says so, and is counted
    // once it is served (usage.rs).
    let counted = headers.contains_key("x-pad-open").then(|| name.clone());
    // A page that has the pad at a sequence says so, and is told it has it
    // rather than sent it all again. It reads again on every welcome to its
    // room and whenever anybody joins or leaves it, and for a 78 MB pad each
    // was 9 MB more to download (18 October). Who it is to the pad is said
    // either way: that is what a read after a change of access is for.
    let since = headers
        .get("x-pad-seq")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|_| counted.is_none());
    // And a page that has the pad whole as it was at a sequence says that
    // too, and is sent only what changed since (`Store::open_since`).
    let had = headers
        .get("x-pad-since")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<pad::Had>().ok())
        .filter(|_| counted.is_none());
    let code = headers
        .get("x-pad-code")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    // An owned pad says who may see it; an anonymous one is anybody's. Asked
    // after the slot and the permit, not before: the answer is a database
    // lookup, and a flood of reads the limits would refuse should not get one
    // each first. Asked with the read itself — the session, the access, and
    // opening the pad, which are filesystem calls — in one trip to the
    // blocking pool: three trips were more of a small read's cost than the
    // work (12 November, docs/dev/scaling.md).
    let (pads, names, pad) = (state.pads.clone(), state.names.clone(), name.clone());
    let caller = caller_ip(&headers, peer.ip(), state.trust_forwarded);
    let looked = http_accounts::as_caller(&state, &headers, move |accounts, user| {
        let access = accounts.access(&pad, user.map(|u| u.id), code.as_deref())?;
        let answer = |looked| Ok::<_, accounts::AccountError>((access.clone(), looked));
        if !may_be_told(&names, caller, &pad, &access) {
            return answer(Looked::TooMany);
        }
        let told = |found| names.told(caller, &pad, std::time::Instant::now(), found);
        if access.deleted || access.role == accounts::Role::None {
            told(true);
            return answer(Looked::Refused);
        }
        if let Some(since) = since {
            if let Ok(Some(seq)) = pads.unchanged_since(&pad, since, had) {
                told(true);
                return answer(Looked::Unchanged(seq));
            }
        }
        let opened = pads.open_since(&pad, had);
        if let Ok(opened) = &opened {
            told(opened.is_some() || access.owner.is_some());
        }
        answer(Looked::Opened(opened))
    })
    .await;
    let (access, looked) = match looked {
        Ok(looked) => looked,
        Err(e) => {
            tracing::error!(pad = %name, error = %e.message(), "could not look up who may open a pad; refused");
            return http_accounts::UNCHECKED.into_response();
        }
    };
    if matches!(looked, Looked::TooMany) {
        return TOO_MANY_NAMES.into_response();
    }
    // Deleted is not private: the page says which, so an owner who deleted
    // it in another tab is not told to sign in as someone else.
    if access.deleted {
        return (StatusCode::GONE, "this pad was deleted by its owner").into_response();
    }
    if access.role == accounts::Role::None {
        // A code was presented and matched no link: it was reset or revoked,
        // and the page can say so — and forget it — rather than only that the
        // pad is private.
        let dead = headers.contains_key("x-pad-code") && access.link_role.is_none();
        let why = if dead {
            "the link you opened no longer works"
        } else {
            "this pad is private"
        };
        return (StatusCode::FORBIDDEN, why).into_response();
    }
    let view = http_accounts::AccessView::from(&access);
    let opened = match looked {
        Looked::Unchanged(seq) => {
            return with_bases(
                Json(PadBody {
                    exists: true,
                    access: view,
                    seq,
                    files: Default::default(),
                    unchanged: true,
                })
                .into_response(),
            )
        }
        Looked::Refused | Looked::TooMany => unreachable!("refusals are answered above"),
        Looked::Opened(opened) => opened,
    };
    if let (Some(pad), Ok(_)) = (counted, &opened) {
        if !usage::is_check(&headers) {
            usage::count_open(&state, pad);
        }
    }
    match opened {
        // `exists` and who you are to this pad, then the stored object's own
        // fields. The stored document starts with `{`, which `open_for_read`
        // left off.
        Ok(Some(opened)) => with_bases(stream_json(
            format!(
                r#"{{"exists":true,"access":{},"#,
                serde_json::to_string(&view).unwrap_or_else(|_| "{}".into())
            ),
            opened,
            held,
        )),
        Ok(None) => with_bases(
            Json(PadBody {
                exists: false,
                access: view,
                seq: 0,
                files: Default::default(),
                unchanged: false,
            })
            .into_response(),
        ),
        Err(e) => refuse(e).into_response(),
    }
}

/// Who may look at a pad's history: whoever may read the pad. And who may
/// keep a version of it now: whoever may write it.
async fn history_access(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    peer: SocketAddr,
    name: &str,
    write: bool,
) -> Result<(), (StatusCode, &'static str)> {
    pad_access(
        state,
        headers,
        peer,
        name,
        write,
        "only someone who can edit this pad can keep a version of it",
    )
    .await
}

/// Whoever may read a pad, or with `write` whoever may edit it — refused
/// otherwise, with `cannot` said to a reader who may not write.
async fn pad_access(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    peer: SocketAddr,
    name: &str,
    write: bool,
    cannot: &'static str,
) -> Result<(), (StatusCode, &'static str)> {
    let caller = caller_ip(headers, peer.ip(), state.trust_forwarded);
    let access = look_up(state, headers, caller, name).await?;
    if access.deleted {
        return Err((StatusCode::GONE, "this pad was deleted by its owner"));
    }
    let enough = if write {
        access.role >= accounts::Role::Editor
    } else {
        access.role > accounts::Role::None
    };
    if !enough {
        return Err((
            StatusCode::FORBIDDEN,
            if write && access.role > accounts::Role::None {
                cannot
            } else {
                "this pad is private"
            },
        ));
    }
    Ok(())
}

/// What Run last printed in the pad, for whoever may read it; 204 when it has
/// not been run.
async fn last_run(
    Path(name): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
) -> axum::response::Response {
    if let Err(refused) = pad_access(&state, &headers, peer, &name, false, "").await {
        return refused.into_response();
    }
    let pads = state.pads.clone();
    match tokio::task::spawn_blocking(move || pads.last_run(&name)).await {
        Ok(Ok(Some(run))) => Json(run).into_response(),
        Ok(Ok(None)) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(e)) => refuse(e).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "reading the last run failed",
        )
            .into_response(),
    }
}

/// A Run's output kept as the pad's last, from whoever may edit it, and
/// charged to their address's day as a write is — only what it adds, since
/// it replaces the one before.
async fn keep_last_run(
    Path(name): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
    body: axum::body::Body,
) -> axum::response::Response {
    // Read as a write's body is, within the same budget and deadlines — it
    // took no permit, but nothing bounded how many arrived at once, or how
    // slowly.
    let received = match receive(&state, &headers, body, MAX_RUN_HTTP_BODY).await {
        Ok(received) => received,
        Err(refused) => return refused.into_response(),
    };
    let run = match received.parse::<pad::LastRun>() {
        Ok(run) => run,
        Err(refused) => return refused.into_response(),
    };
    if let Err(refused) = pad_access(
        &state,
        &headers,
        peer,
        &name,
        true,
        "only someone who can edit this pad can keep its output",
    )
    .await
    {
        return refused.into_response();
    }
    let caller = caller_ip(&headers, peer.ip(), state.trust_forwarded);
    let now = std::time::Instant::now();
    let allowance = state
        .growth
        .remaining(caller, now, caller_plan(&state, &headers).await);
    let pads = state.pads.clone();
    match tokio::task::spawn_blocking(move || pads.keep_run(&name, &run, allowance)).await {
        Ok(Ok(Some(grew))) => {
            state.growth.charge(caller, now, grew);
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(Ok(None)) => (
            StatusCode::NOT_FOUND,
            "there is no pad here to keep a run with",
        )
            .into_response(),
        Ok(Err(e)) => refuse(e).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "keeping the last run failed",
        )
            .into_response(),
    }
}

/// A pad's kept versions, newest first: when, how many files, how big.
async fn history(
    Path(name): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
) -> axum::response::Response {
    if let Err(refused) = history_access(&state, &headers, peer, &name, false).await {
        return refused.into_response();
    }
    let pads = state.pads.clone();
    match tokio::task::spawn_blocking(move || pads.history(&name)).await {
        Ok(Ok(versions)) => Json(versions).into_response(),
        Ok(Err(e)) => refuse(e).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "reading the history failed",
        )
            .into_response(),
    }
}

/// One version's files, as a read of the pad gives its files.
///
/// Let in as a read is and sent as one is, from its blobs, holding the same
/// slot and permit until the last byte has gone. It was neither: built whole
/// in memory — a version is as big as the pad was, up to 200 MiB — and
/// outside every bound on reads, so a few at once could take the relay's
/// memory and everyone's sessions with it (audit B03).
async fn version(
    Path((name, id)): Path<(String, u64)>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
) -> axum::response::Response {
    let held = match admit_read(&state, &headers, peer).await {
        Ok(held) => held,
        Err(refused) => return refused.into_response(),
    };
    if let Err(refused) = history_access(&state, &headers, peer, &name, false).await {
        return refused.into_response();
    }
    let pads = state.pads.clone();
    match tokio::task::spawn_blocking(move || pads.open_version(&name, id)).await {
        Ok(Ok(Some(opened))) => stream_json("{".to_string(), opened, held),
        Ok(Ok(None)) => (
            StatusCode::NOT_FOUND,
            "no such version of this pad, or no longer kept",
        )
            .into_response(),
        Ok(Err(e)) => refuse(e).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "reading the version failed",
        )
            .into_response(),
    }
}

/// The pad as it is now kept as a version, before a restore replaces it,
/// so the restore can be undone the same way. Charged to the address for what
/// it adds, as a write is: its rows, its text being the pad's.
async fn keep_version(
    Path(name): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
) -> axum::response::Response {
    if let Err(refused) = history_access(&state, &headers, peer, &name, true).await {
        return refused.into_response();
    }
    // Kept as the pad's plan keeps history.
    let plan = pad_plan(&state, &headers, &name).await;
    let caller = caller_ip(&headers, peer.ip(), state.trust_forwarded);
    let now = std::time::Instant::now();
    let allowance = state
        .growth
        .remaining(caller, now, caller_plan(&state, &headers).await);
    let pads = state.pads.clone();
    match tokio::task::spawn_blocking(move || pads.keep_within(&name, plan, allowance)).await {
        Ok(Ok(kept)) => {
            state
                .growth
                .charge(caller, now, kept.map_or(0, |(_, grew)| grew));
            Json(serde_json::json!({ "id": kept.map(|(id, _)| id) })).into_response()
        }
        Ok(Err(e)) => refuse(e).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "keeping the version failed",
        )
            .into_response(),
    }
}

/// What a chat app shows for a pad link: a page of Open Graph tags.
///
/// The front sends link-preview bots here instead of to the page, which they
/// cannot run (`$unfurl` in deploy/nginx/sites.conf). Asked as nobody: no cookie and
/// no link code go into the access check, so a preview says what anyone
/// with the bare link may see, whoever fetches it. A pad only some people
/// may view gets a card saying it is private and nothing of its contents —
/// the code that would open it is after the `#`, which never reaches a
/// server.
async fn unfurl(
    Path(name): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
) -> axum::response::Response {
    let caller = caller_ip(&headers, peer.ip(), state.trust_forwarded);
    let Ok(_slot) = state
        .quota
        .claim(caller, std::time::Instant::now(), quota::Kind::Read)
    else {
        return (StatusCode::TOO_MANY_REQUESTS, "too many requests").into_response();
    };
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .filter(|h| {
            h.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-.:".contains(&b))
        })
        .unwrap_or("code.rishwanth.dev")
        .to_string();
    let name = name.to_ascii_lowercase();
    if pad::check_name(&name).is_err() {
        return card(
            &host,
            "",
            "code.rishwanth.dev",
            "A pad: files you can edit together and run in the browser, nothing to install.",
        );
    }
    let access = match look_up(&state, &axum::http::HeaderMap::new(), caller, &name).await {
        Ok(access) => access,
        Err(refused) if refused == TOO_MANY_NAMES => return refused.into_response(),
        // Who may see it is not known, so nothing of it is said.
        Err(_) => {
            return card(
                &host,
                &name,
                &name,
                "A pad: files you can edit together and run in the browser.",
            )
        }
    };
    if access.deleted {
        return card(&host, &name, &name, "This pad was deleted by its owner.");
    }
    if access.role == accounts::Role::None {
        return card(
            &host,
            &name,
            &name,
            "A private pad. Open the link to see it, if it was shared with you.",
        );
    }
    let pads = state.pads.clone();
    let lookup = name.clone();
    let summary = tokio::task::spawn_blocking(move || pads.summary(&lookup)).await;
    let description = match summary {
        Ok(Ok(Some(summary))) => describe(&summary),
        Ok(Ok(None)) => "An empty pad. Open it and start typing: files you can edit together and run in the browser.".to_string(),
        _ => "A pad: files you can edit together and run in the browser.".to_string(),
    };
    card(&host, &name, &name, &description)
}

/// A pad in a sentence or two: its files, and the first lines of the one a
/// reader would open first.
fn describe(summary: &pad::Summary) -> String {
    let files = match summary.files {
        1 => "1 file".to_string(),
        n => format!("{n} files"),
    };
    let mut names = summary.paths.join(", ");
    if summary.files > summary.paths.len() {
        names.push_str(", …");
    }
    let mut out = format!("{files}: {names}");
    if let Some((path, text)) = &summary.lead {
        let lines: Vec<&str> = text
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .take(4)
            .collect();
        if !lines.is_empty() {
            out.push_str(&format!(" — {path}: {}", lines.join(" · ")));
        }
    }
    if let Some((path, output)) = &summary.ran {
        let plain = plain(output);
        let lines: Vec<&str> = plain
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .take(3)
            .collect();
        if !lines.is_empty() {
            out.push_str(&format!(" — ran {path}: {}", lines.join(" · ")));
        }
    }
    shorten(&out, 280)
}

/// A terminal's text without its escapes — colours, cursor moves, titles —
/// for a preview that is only text.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                // CSI: parameters, then one final letter.
                Some('[') => {
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                // OSC: to BEL, or to ESC \.
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\x07' || (c == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\r' => {}
            c if c.is_control() && c != '\n' && c != '\t' => {}
            c => out.push(c),
        }
    }
    out
}

fn shorten(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let cut: String = text.chars().take(max - 1).collect();
    format!("{}…", cut.trim_end())
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

/// The page a bot reads: title, description, image, and where the pad is.
/// Not to be indexed — a pad is not a page for search engines — and short-
/// lived in caches, as the pad changes.
fn card(host: &str, name: &str, title: &str, description: &str) -> axum::response::Response {
    let url = format!("https://{host}/{name}");
    let (title, description, url) = (escape(title), escape(description), escape(&url));
    let image = escape(&format!("https://{host}/og.png"));
    let html = format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{title}</title>
<meta name="description" content="{description}">
<meta name="robots" content="noindex">
<meta property="og:site_name" content="code.rishwanth.dev">
<meta property="og:type" content="website">
<meta property="og:title" content="{title}">
<meta property="og:description" content="{description}">
<meta property="og:url" content="{url}">
<meta property="og:image" content="{image}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{title}">
<meta name="twitter:description" content="{description}">
<link rel="canonical" href="{url}">
</head><body><h1>{title}</h1><p>{description}</p><p><a href="{url}">Open it</a></p></body></html>"#
    );
    (
        [
            (axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (axum::http::header::CACHE_CONTROL, "public, max-age=300"),
        ],
        html,
    )
        .into_response()
}

/**
 * A pad read, saying that this relay holds a whole file or a deletion to the
 * version its `base` names, and an empty `base` to a file not being there
 * (`pad::Store::write_within`). A page sends those only to a relay that says
 * so: one that does not refuses an empty base as stale every time.
 */
fn with_bases(mut response: axum::response::Response) -> axum::response::Response {
    response
        .headers_mut()
        .insert("x-pad-bases", axum::http::HeaderValue::from_static("1"));
    response
}

/// A stored document — a pad, or a version of one — sent from its files with
/// `head` put in front: `{` and whatever fields the caller adds.
///
/// `held` is what has to last as long as the sending: the address's read slot
/// and the global permit. It rides inside the body stream, so it is released
/// when the last byte goes or the client disappears — not when this function
/// returns, which is before a single byte of the body has moved. Held by the
/// handler instead, the bound would cover nothing but opening the file.
fn stream_json(
    head: String,
    opened: pad::Opened,
    held: impl Send + 'static,
) -> axum::response::Response {
    use futures_util::{StreamExt, TryStreamExt};

    let head_len = head.len() as u64;
    // A pad whose blobs were all read as the read was put together
    // (`pad::INLINE_BLOB`) is one buffer: sent as it is, with no stream, no
    // blob held and no slot kept past the handler.
    if let [pad::Part::Bytes(bytes)] = opened.parts.as_slice() {
        let mut whole = head.into_bytes();
        whole.extend_from_slice(bytes);
        drop(held);
        return axum::response::Response::builder()
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from(whole))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }
    // Kept until the body is sent or dropped: the store deletes a blob a
    // write let go of only once nothing is sending it.
    let reading = opened.reading;
    // Each blob opened when it is reached, not all at the start: a read holds
    // one file open, whatever the pad has in it.
    let rest = futures_util::stream::iter(opened.parts)
        .map(|part| match part {
            pad::Part::Bytes(bytes) => futures_util::stream::once(async move {
                Ok::<_, std::io::Error>(axum::body::Bytes::from(bytes))
            })
            .boxed(),
            // A blob read 64 KiB at a time: ReaderStream's 4 KiB made a
            // 200 MiB pad fifty thousand trips to the blocking pool.
            pad::Part::Blob(path) => futures_util::stream::once(tokio::fs::File::open(path))
                .map_ok(|file| tokio_util::io::ReaderStream::with_capacity(file, READ_CHUNK))
                .try_flatten()
                .boxed(),
        })
        .flatten();
    let body = coalesced(
        futures_util::stream::once(async move {
            Ok::<_, std::io::Error>(axum::body::Bytes::from(head))
        })
        .chain(rest)
        .boxed(),
        READ_CHUNK,
    )
    .map(move |chunk| {
        let _held = (&held, &reading);
        // The answer has begun, so all its reader sees is that it stopped.
        if let Err(e) = &chunk {
            tracing::error!(error = %e, "a pad being sent could not be read to its end");
        }
        chunk
    });
    axum::response::Response::builder()
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .header(
            axum::http::header::CONTENT_LENGTH,
            head_len + opened.remaining,
        )
        .body(axum::body::Body::from_stream(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// What a socket reads into and writes through, each way.
const WS_BUFFER: usize = 16 * 1024;

/// What a pad read is sent in. Its pieces — the pad's fields, each file's
/// own few bytes of JSON around its text — are mostly tiny, and sent one by
/// one each was a write and, without Nagle, a packet: a 40 KB pad of twenty
/// files was some sixty (measured 30 October, docs/dev/scaling.md).
const READ_CHUNK: usize = 64 * 1024;

/// A body's pieces joined into writes of at least `size` bytes, a piece that
/// big already passed on as it is.
fn coalesced(
    pieces: futures_util::stream::BoxStream<'static, Result<axum::body::Bytes, std::io::Error>>,
    size: usize,
) -> impl futures_util::Stream<Item = Result<axum::body::Bytes, std::io::Error>> {
    use futures_util::StreamExt;
    futures_util::stream::unfold(Some((pieces, Vec::new())), move |state| async move {
        let (mut pieces, mut held) = state?;
        loop {
            match pieces.next().await {
                Some(Ok(piece)) if held.is_empty() && piece.len() >= size => {
                    return Some((Ok(piece), Some((pieces, held))));
                }
                Some(Ok(piece)) => {
                    held.extend_from_slice(&piece);
                    if held.len() >= size {
                        let out = axum::body::Bytes::from(std::mem::take(&mut held));
                        return Some((Ok(out), Some((pieces, held))));
                    }
                }
                Some(Err(e)) => return Some((Err(e), None)),
                None if held.is_empty() => return None,
                None => return Some((Ok(axum::body::Bytes::from(held)), None)),
            }
        }
    })
}

/// A request body read off the wire, and the room it holds in
/// [`PAD_BODY_BUDGET`] until this is dropped — which the caller does when it
/// is done with what it parsed from it, not when the bytes are parsed.
struct Received {
    bytes: axum::body::Bytes,
    _held: tokio::sync::OwnedSemaphorePermit,
}

impl Received {
    fn len(&self) -> usize {
        self.bytes.len()
    }

    /// The body as JSON, refused as axum's `Json` would refuse it: 400 for
    /// what is not JSON, 422 for JSON of the wrong shape.
    fn parse<T: serde::de::DeserializeOwned>(&self) -> Result<T, (StatusCode, String)> {
        Json::<T>::from_bytes(&self.bytes)
            .map(|Json(value)| value)
            .map_err(|rejection| (rejection.status(), rejection.body_text()))
    }
}

/// A JSON request body of at most `limit` bytes, read before anything waits
/// on a write permit and taking room in [`PAD_BODY_BUDGET`] as its bytes
/// arrive (see [`LARGEST_WRITES_AT_ONCE`]). Refused with 408 when nothing
/// arrives for [`BODY_IDLE`] or all of it has not within [`BODY_LONGEST`],
/// 413 past `limit` — said before a byte is read when the declared length
/// is already over — and 503 when no room is free within [`PAD_WRITE_WAIT`].
///
/// Room is taken a chunk at a time rather than for the declared length at
/// the start, because a declared length costs nothing to send: two requests
/// claiming 33 MiB and sending none of it would hold the whole budget, which
/// is the stall this replaced. The price is that two large bodies arriving
/// together into a nearly full budget can each wait on the room the other
/// holds; the one that has waited longest gives up first, with a 503 the page
/// tries again after, and the other goes on.
async fn receive(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    body: axum::body::Body,
    limit: usize,
) -> Result<Received, (StatusCode, String)> {
    if !json_content_type(headers) {
        return Err((
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Expected request with `Content-Type: application/json`".to_string(),
        ));
    }
    receive_bytes(state, headers, body, limit).await
}

/// The same, of any type: a file's own bytes (http_files.rs). Only for a
/// `PUT`, which no page of another site can send here without asking first —
/// and there is no CORS layer to say yes — where a JSON type is what keeps a
/// cross-site form's `POST` out of the routes above.
async fn receive_bytes(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    body: axum::body::Body,
    limit: usize,
) -> Result<Received, (StatusCode, String)> {
    use futures_util::StreamExt;

    let too_big = || {
        let most = if limit >= 1024 * 1024 {
            format!("{} MB", limit / (1024 * 1024))
        } else {
            format!("{} KB", limit / 1024)
        };
        (
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("this request is bigger than the {most} one may be"),
        )
    };
    let shutting_down = || {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "the server is shutting down".to_string(),
        )
    };
    let declared = headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|n| n > limit as u64) {
        return Err(too_big());
    }

    let mut held = state
        .receiving
        .clone()
        .acquire_many_owned(0)
        .await
        .map_err(|_| shutting_down())?;
    // The chunks as they came, joined once at the end: grown in place, the
    // buffer would be up to twice what arrived, and the budget counts what
    // arrived.
    let mut chunks = Vec::new();
    let mut total = 0usize;
    let mut stream = body.into_data_stream();
    let longest = tokio::time::Instant::now() + BODY_LONGEST;
    loop {
        let wait = (tokio::time::Instant::now() + state.body_idle).min(longest);
        let chunk = match tokio::time::timeout_at(wait, stream.next()).await {
            Ok(Some(Ok(chunk))) => chunk,
            Ok(None) => break,
            Ok(Some(Err(e))) => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    format!("the request's body did not arrive whole: {e}"),
                ))
            }
            Err(_) => {
                return Err((
                    StatusCode::REQUEST_TIMEOUT,
                    "the rest of this request never arrived — try again".to_string(),
                ))
            }
        };
        total += chunk.len();
        if total > limit {
            return Err(too_big());
        }
        // `total` is at most `limit`, a few tens of MiB, so it fits.
        let room = tokio::time::timeout(
            PAD_WRITE_WAIT,
            state
                .receiving
                .clone()
                .acquire_many_owned(chunk.len() as u32),
        )
        .await;
        match room {
            Ok(Ok(room)) => held.merge(room),
            Ok(Err(_)) => return Err(shutting_down()),
            Err(_) => {
                return Err((
                    StatusCode::SERVICE_UNAVAILABLE,
                    "the server is busy saving other pads — try again in a moment".to_string(),
                ))
            }
        }
        chunks.push(chunk);
    }
    let bytes = match chunks.len() {
        0 => axum::body::Bytes::new(),
        1 => chunks.pop().expect("one chunk"),
        _ => {
            let mut joined = Vec::with_capacity(total);
            for chunk in chunks.drain(..) {
                joined.extend_from_slice(&chunk);
            }
            joined.into()
        }
    };
    Ok(Received { bytes, _held: held })
}

/// Whether the request says its body is JSON, as axum's `Json` asks:
/// `application/json`, or any `application/…+json`.
fn json_content_type(headers: &axum::http::HeaderMap) -> bool {
    let Some(value) = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let essence = value
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    essence == "application/json"
        || (essence.starts_with("application/") && essence.ends_with("+json"))
}

/// A body no bigger than this is parsed where it is, which is quicker than
/// handing it to another thread: microseconds, and nearly every save.
const PARSE_HERE: usize = 64 * 1024;

/// A write that may be stored: its changes, whatever else was read with them,
/// and what it holds until it is in.
struct Placed<T> {
    writes: Vec<pad::Write>,
    with: T,
    _held: (
        Vec<tokio::sync::OwnedMutexGuard<()>>,
        tokio::sync::OwnedSemaphorePermit,
        tokio::sync::OwnedSemaphorePermit,
    ),
}

/// What a write waits for before it is stored, all of it within
/// [`PAD_WRITE_WAIT`]: its turn, at the account's pads when the pad is an
/// account's, and otherwise at each file it edits; its share of what its
/// address may have going at once; and the [`WRITE_PERMITS`] for its `len`
/// bytes, one a [`WRITE_UNIT`]. `read` makes the changes out of those bytes,
/// first of all, to know which files they are.
///
/// In that order, everywhere, so nothing waits for what is waiting on it, and
/// a save holds nothing of anybody else's while it waits: a turn is only for
/// those saving to the same thing, a share for those at the same address, and
/// the permits are everybody's. They were taken first until 23 December:
/// sixty-six saves to one account's pads, which go in one at a time, held
/// every permit while they queued. Before that they were taken before the
/// body had arrived (audit B04).
async fn write_place<T: Send + 'static>(
    state: &AppState,
    caller: std::net::IpAddr,
    name: &str,
    owner: Option<i64>,
    len: usize,
    read: impl FnOnce() -> Result<(Vec<pad::Write>, T), (StatusCode, String)> + Send + 'static,
) -> Result<Placed<T>, (StatusCode, String)> {
    let units = len.div_ceil(WRITE_UNIT).clamp(1, WRITE_PERMITS) as u32;
    let closing = |_| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "the server is shutting down".to_string(),
        )
    };
    let share = shared(&state.writing_from, caller, || {
        tokio::sync::Semaphore::new(ADDRESS_WRITE_PERMITS)
    });
    let placed = async {
        let (writes, with) = if len <= PARSE_HERE {
            read()?
        } else {
            tokio::task::spawn_blocking(read).await.map_err(|_| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "reading the request failed".to_string(),
                )
            })??
        };
        let mut turns = Vec::new();
        match owner {
            Some(owner) => {
                let turn = shared(&state.account_writes, owner, Default::default);
                turns.push(turn.lock_owned().await);
            }
            None => {
                for path in pad::edited(&writes) {
                    let file = (name.to_string(), path.to_string());
                    let turn = shared(&state.file_edits, file, Default::default);
                    turns.push(turn.lock_owned().await);
                }
            }
        }
        let share = share.acquire_many_owned(units).await.map_err(closing)?;
        let permit = state.writing.clone().acquire_many_owned(units);
        let permit = permit.await.map_err(closing)?;
        Ok(Placed {
            writes,
            with,
            _held: (turns, share, permit),
        })
    };
    tokio::time::timeout(PAD_WRITE_WAIT, placed)
        .await
        .unwrap_or_else(|_| {
            Err((
                StatusCode::SERVICE_UNAVAILABLE,
                "the server is busy saving other pads — try again in a moment".to_string(),
            ))
        })
}

async fn write_pad(
    Path(name): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
    body: axum::body::Body,
) -> Result<Json<Wrote>, (StatusCode, String)> {
    let received = receive(&state, &headers, body, MAX_PAD_HTTP_BODY).await?;
    let (wrote, _received) =
        store_writes(&state, &headers, peer, &name, received.len(), move || {
            let body: WriteBody = received.parse()?;
            Ok((body.writes, received))
        })
        .await?;
    // A page tells its room itself, with what it knows of the change (a
    // rename's two names). A program has no room to tell: it asks, and
    // whoever has the pad open sees what it wrote (http_files.rs).
    if headers.contains_key("x-pad-notify") {
        http_files::tell_room(&state, &name, wrote.seq);
    }
    Ok(Json(wrote))
}

/// Who somebody is to a pad they mean to write to, or why they may not.
/// Writing needs an edit link or the pad itself; viewing is not enough. An
/// anonymous pad lets everyone write, as it always has.
fn may_write(
    access: Result<accounts::Access, (StatusCode, &'static str)>,
) -> Result<accounts::Access, (StatusCode, String)> {
    let access = access.map_err(|(code, why)| (code, why.to_string()))?;
    if access.deleted {
        return Err((
            StatusCode::GONE,
            "this pad was deleted by its owner".to_string(),
        ));
    }
    if access.role < accounts::Role::Editor {
        return Err((
            StatusCode::FORBIDDEN,
            if access.role == accounts::Role::None {
                "this pad is private".to_string()
            } else {
                "you can view this pad but not change it".to_string()
            },
        ));
    }
    Ok(access)
}

/// Writes into a pad, for whoever the request is from: refused unless they
/// may change it, held to the pad's tier and to what the caller and the
/// pad's account may still add, and counted against both once in.
///
/// `read` makes the writes out of the request's `len` bytes, and hands back
/// with them whatever is to last until they are in — the body's room among it
/// — or is wanted after. Off the async workers unless it is small: there are
/// two on the box, and 33 MB of JSON or 24 of base64 held up every session's
/// frames while it was read.
async fn store_writes<T: Send + 'static>(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    peer: SocketAddr,
    name: &str,
    len: usize,
    read: impl FnOnce() -> Result<(Vec<pad::Write>, T), (StatusCode, String)> + Send + 'static,
) -> Result<(Wrote, T), (StatusCode, String)> {
    let name = name.to_string();
    let caller = caller_ip(headers, peer.ip(), state.trust_forwarded);
    let mut access = may_write(look_up(state, headers, caller, &name).await)?;
    let placed = write_place(state, caller, &name, access.owner, len, read).await?;
    // Held to the end by a save to a pad nobody owns: `AppState::claims`. Not
    // while it waited above: an account taking a name would wait as long, and
    // every other save behind it.
    let _unclaimed = match access.owner {
        Some(_) => None,
        None => Some(state.claims.clone().read_owned().await),
    };
    // Asked again now that it is this write's turn: the first answer is as old
    // as the wait was, and the pad may have been deleted, or closed to them, or
    // become somebody's in the meantime.
    let placed_for = access.owner;
    access = may_write(http_accounts::access(state, headers, &name).await)?;
    if access.owner != placed_for {
        // An account's now, whose turn this has not waited for.
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "this pad has just become somebody's — try again in a moment".to_string(),
        ));
    }
    let now = std::time::Instant::now();
    // The pad is held to its owner's plan; what may be added today, to the
    // writer's.
    let plan = owner_plan(state, access.owner).await;
    let tier = plan::Tier::of(access.owner.map(|_| plan));
    let by_address = state
        .growth
        .remaining(caller, now, caller_plan(state, headers).await);
    // An owned pad also draws on its account's room, whoever is writing —
    // and a room that cannot be counted is none, not all of it.
    let by_account = match access.owner {
        Some(owner) => {
            let (accounts, pad) = (state.accounts.clone(), name.clone());
            http_accounts::blocking(move || {
                Ok::<_, accounts::AccountError>(
                    accounts
                        .room_for(owner, &pad)?
                        .saturating_sub(accounts.bytes_of(&pad)?),
                )
            })
            .await
            .map_err(|e| {
                tracing::error!(pad = %name, error = %e.message(), "could not count an account's room; write refused");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "the server could not check the room this pad's account has left — try again in a moment"
                        .to_string(),
                )
            })?
        }
        None => u64::MAX,
    };
    let allowance = pad::Allowance {
        address: by_address,
        account: by_account,
    };

    // Read, modify and rename under a lock: blocking work, kept off the workers
    // that carry every session's frames.
    let pads = state.pads.clone();
    let pad_name = name.clone();
    let Placed {
        writes,
        with,
        _held,
    } = placed;
    let written = tokio::task::spawn_blocking(move || {
        pads.write_shared(&pad_name, writes.into(), allowance, tier)
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "storing the pad failed".to_string(),
        )
    })?
    .map_err(|e| {
        // Refused for the account's room rather than the address's
        // day: say which, or the advice is wrong.
        if e == pad::Error::OverRoom {
            (
                StatusCode::INSUFFICIENT_STORAGE,
                accounts::AccountError::OverQuota(state.accounts.limits_of(plan).bytes).message(),
            )
        } else {
            refuse(e)
        }
    })?;
    state.growth.charge(caller, now, written.grew);
    if access.owner.is_some() {
        let accounts = state.accounts.clone();
        let (bytes, files) = (written.bytes, written.files);
        let pad = name.clone();
        // The write is in, so this cannot refuse it; it can say so. Left
        // unsaid, the account's room went on being counted at the size before.
        if let Err(e) =
            http_accounts::blocking(move || accounts.record_size(&pad, bytes, files)).await
        {
            tracing::error!(pad = %name, error = %e.message(), "could not record an owned pad's size");
        }
    }
    // There now, whatever its address asks after next.
    if written.seq > 0 {
        state.names.told(caller, &name, now, true);
    }
    let wrote = Wrote {
        seq: written.seq,
        hashes: written.hashes,
    };
    Ok((wrote, with))
}

/// `curl -sSf https://ajar.rishwanth.dev/run.sh | sh`
///
/// Install-if-missing and run, for a machine with nothing on it. The script
/// is rewritten to point at whichever relay served it: a self-hosted one
/// would otherwise hand out a script that dials ours, which is both wrong and
/// a quiet way to send someone else's session to a stranger.
///
/// The `Host` header is the only thing that knows the public address, since
/// the relay binds localhost behind a proxy. A caller can spoof it, but the
/// only script affected is the one they are downloading for themselves.
async fn run_script(headers: axum::http::HeaderMap) -> impl IntoResponse {
    const DEFAULT_ORIGIN: &str = "https://ajar.rishwanth.dev";
    let script = include_str!("../../../run.sh");

    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .filter(|h| !h.is_empty() && h.len() < 256 && !h.contains(|c: char| c.is_whitespace()));

    let body = match host {
        Some(host) => {
            // Behind a proxy the hop to us is plain http, so the header is
            // what says what the browser used. Local addresses are the one
            // place where plain http is the honest answer.
            let proto = headers
                .get("x-forwarded-proto")
                .and_then(|v| v.to_str().ok())
                .unwrap_or(
                    if host.starts_with("127.0.0.1") || host.starts_with("localhost") {
                        "http"
                    } else {
                        "https"
                    },
                );
            script.replace(DEFAULT_ORIGIN, &format!("{proto}://{host}"))
        }
        None => script.to_string(),
    };

    (
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; charset=utf-8",
        )],
        body,
    )
}

/// `curl -sSf https://ajar.rishwanth.dev/install.sh | sh`
///
/// Compiled in rather than served from disk: the installer and the relay ship
/// together, so there is no way for the published script to drift from the
/// version that was built, and nothing extra to deploy. Served as written: it
/// names no relay, only GitHub's releases, so there is nothing to rewrite.
async fn install_script() -> impl IntoResponse {
    (
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; charset=utf-8",
        )],
        include_str!("../../../install.sh"),
    )
}

/// Which address the per-address limits should be charged to.
///
/// The **rightmost** `X-Forwarded-For` value, not the leftmost. A proxy
/// *appends* the peer it actually saw, so the last element is the only one it
/// vouched for — everything to the left was supplied by the caller and can say
/// anything. Reading the leftmost made the quota decorative: a client sending
/// `X-Forwarded-For: 1.2.3.4` got that value back out, and rotating it bought
/// a fresh bucket on every request.
///
/// With `--trust-forwarded-for` off, or with no usable header, the socket's own
/// peer is the answer. That is also correct when the proxy replaces the header
/// rather than appending, since then there is only one element.
fn caller_ip(
    headers: &axum::http::HeaderMap,
    peer: std::net::IpAddr,
    trust_forwarded: bool,
) -> std::net::IpAddr {
    if !trust_forwarded {
        return peer;
    }
    // The last header as well as the last hop in it: a proxy may add a line
    // of its own after one the caller sent.
    headers
        .get_all("x-forwarded-for")
        .iter()
        .next_back()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit(',').next())
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(peer)
}

async fn upgrade(
    ws: WebSocketUpgrade,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
) -> impl IntoResponse {
    let caller = caller_ip(&headers, peer.ip(), state.trust_forwarded);
    // Who the cookie says is signed in, for an owned pad's room. Read here,
    // on the upgrade, because it is the one request that carries the cookie
    // — and only from a page of ours: a socket opened by another page on the
    // same site brings the cookie too, and is nobody (audit B02).
    let user = http_accounts::signed_in(&state, &headers).await;
    let gate = ws::Gate {
        accounts: state.accounts.clone(),
        user: user.as_ref().map(|u| u.id),
        // Which sign-in, so that ending it ends what it let this socket do.
        session: user
            .and(http_accounts::session_token(&state, &headers))
            .map(|t| accounts::session_key(&t)),
        // A check's socket is somebody in the room, and not one of the
        // people online the usage counts keep (usage::is_check).
        counted: !usage::is_check(&headers),
    };
    // Cap what one client may send in a single frame. The largest legitimate
    // payload is a workspace snapshot, which the store already refuses above
    // 25 MB — so anything much larger than that is either a bug or an attempt
    // to make the relay allocate on demand.
    //
    // And small buffers: tungstenite reads into 128 KiB and writes through
    // 128 KiB of its own a socket, which made an idle pad tab cost the relay
    // 140 KB — 512 MiB at some 3,500 tabs (measured 30 October,
    // docs/dev/scaling.md). A frame larger than these still passes; it is
    // read and written in more steps.
    ws.max_message_size(32 * 1024 * 1024)
        .max_frame_size(32 * 1024 * 1024)
        .read_buffer_size(WS_BUFFER)
        .write_buffer_size(WS_BUFFER)
        .on_upgrade(move |socket| {
            ws::handle(
                socket,
                state.registry.clone(),
                state.quota.clone(),
                caller,
                gate,
            )
        })
}

#[cfg(test)]
mod tests {
    use super::caller_ip;

    #[test]
    fn a_link_preview_quotes_the_pad_and_escapes_it() {
        let summary = crate::pad::Summary {
            files: 8,
            paths: ["a.py", "b.py", "c.py", "d.py", "e.py", "main.py"]
                .map(String::from)
                .to_vec(),
            lead: Some((
                "main.py".to_string(),
                "\nimport flask\n\napp = Flask(__name__)\n".to_string(),
            )),
            ran: None,
        };
        let said = super::describe(&summary);
        assert!(
            said.starts_with("8 files: a.py, b.py, c.py, d.py, e.py, main.py, …"),
            "{said}"
        );
        assert!(
            said.ends_with("main.py: import flask · app = Flask(__name__)"),
            "{said}"
        );
        assert_eq!(
            super::escape(r#"<script>"a" & 'b'</script>"#),
            "&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;"
        );
        assert_eq!(super::shorten(&"x".repeat(300), 280).chars().count(), 280);
    }

    #[test]
    fn a_link_preview_quotes_the_last_run_without_its_escapes() {
        let summary = crate::pad::Summary {
            files: 1,
            paths: vec!["main.py".to_string()],
            lead: None,
            ran: Some((
                "main.py".to_string(),
                "\x1b]0;title\x07\x1b[32mhello\x1b[0m world\r\n\n42\n\x1b[1;31mdone\x1b[0m\nmore\n"
                    .to_string(),
            )),
        };
        assert_eq!(
            super::describe(&summary),
            "1 file: main.py — ran main.py: hello world · 42 · done"
        );
    }

    #[test]
    fn every_access_log_leaves_out_the_link_code() {
        // Audit B05: the page sends a link's code in `X-Pad-Code`, read in
        // http_accounts.rs, and Caddy logs request headers — blanking Cookie
        // and Authorization by default, but not one it does not know. Read
        // out of the Caddyfile that ships, as the reserved names are, so a
        // site or a log added later without the filter fails here. Caddy
        // itself checks the syntax, at every deploy.
        let caddyfile = include_str!("../../../deploy/Caddyfile");
        let logs: Vec<&str> = caddyfile
            .split("\n\tlog {")
            .skip(1)
            .map(|rest| rest.split("\n\t}").next().unwrap_or_default())
            .collect();
        assert_eq!(logs.len(), 3, "one access log a site");
        for log in logs {
            for header in ["X-Pad-Code", "Cookie", "Authorization"] {
                assert!(
                    log.contains(&format!("request>headers>{header} delete")),
                    "a log keeps {header}:{log}"
                );
            }
            assert!(log.contains("wrap json"), "the logs are still JSON:{log}");
        }
    }

    #[test]
    fn nginx_s_access_logs_leave_it_out_too() {
        // The front since 14 November. It logs what a format names and
        // nothing else, so the format is what to look at: none of those
        // headers, nor a query string, which on the way back from Google or
        // GitHub holds a sign-in's one-time code.
        let conf = include_str!("../../../deploy/nginx/nginx.conf");
        let sites = include_str!("../../../deploy/nginx/sites.conf");
        let lines = |of: &'static str, what: &'static str| {
            of.lines()
                .map(str::trim)
                .filter(move |l| l.starts_with(what))
        };
        let formats: Vec<&str> = lines(conf, "log_format")
            .chain(lines(sites, "log_format"))
            .collect();
        assert_eq!(formats.len(), 1, "one format, checked here: {formats:?}");
        let format = formats[0]
            .strip_prefix("log_format ajar escape=json ")
            .unwrap();
        for kept in [
            "pad_code",
            "cookie",
            "authorization",
            "$args",
            "$query_string",
            "$request_uri",
            "$request\"",
            "$http_referer",
            "$arg_",
        ] {
            assert!(!format.contains(kept), "the log keeps {kept}: {format}");
        }
        // Every site logs in it, and in nothing nginx defines for itself:
        // `combined`, the default, has the whole address.
        let logs: Vec<&str> = lines(conf, "access_log")
            .chain(lines(sites, "access_log"))
            .collect();
        assert_eq!(logs.len(), 4, "off, and one a site: {logs:?}");
        for log in logs {
            assert!(
                log == "access_log off;" || log.ends_with(" ajar;"),
                "a log in another format: {log}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_peer_that_stops_reading_is_cut_off() {
        // Connected and silent: never reads a byte. Without the option the
        // server's writes would park once the buffers fill, for good.
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _client = std::net::TcpStream::connect(addr).unwrap();
        let (mut server, _) = listener.accept().await.unwrap();
        super::prepare_socket(&server, std::time::Duration::from_secs(2));
        let chunk = vec![0u8; 64 * 1024];
        let outcome = tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                if let Err(e) = server.write_all(&chunk).await {
                    return e;
                }
            }
        })
        .await;
        let error = outcome.expect("writes to a peer that stopped reading never failed");
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut, "{error}");
    }
    use axum::http::HeaderMap;
    use std::net::IpAddr;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    fn forwarded(value: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", value.parse().unwrap());
        h
    }

    #[test]
    fn a_caller_cannot_choose_its_own_address() {
        // The whole point. Caddy appends the peer it saw, so a client that
        // sends its own X-Forwarded-For produces `<theirs>, <real>` — and the
        // limits must charge the real one. Reading the leftmost here is what
        // made every per-address limit in the relay decorative.
        let headers = forwarded("1.2.3.4, 203.0.113.9");
        assert_eq!(
            caller_ip(&headers, ip("127.0.0.1"), true),
            ip("203.0.113.9")
        );
    }

    #[test]
    fn a_forged_header_beside_the_proxy_s_is_not_the_one_read() {
        // A proxy may add a header of its own after the caller's, rather than
        // to it. Ours replaces it; somebody else's may not.
        let mut headers = forwarded("1.2.3.4");
        headers.append("x-forwarded-for", "203.0.113.9".parse().unwrap());
        assert_eq!(
            caller_ip(&headers, ip("127.0.0.1"), true),
            ip("203.0.113.9")
        );
    }

    #[test]
    fn a_long_forged_chain_still_charges_the_last_hop() {
        let headers = forwarded("9.9.9.9, 8.8.8.8, 7.7.7.7, 203.0.113.9");
        assert_eq!(
            caller_ip(&headers, ip("127.0.0.1"), true),
            ip("203.0.113.9")
        );
    }

    #[test]
    fn one_honest_value_is_used_as_it_stands() {
        // A proxy that replaces rather than appends leaves a single element.
        let headers = forwarded("203.0.113.9");
        assert_eq!(
            caller_ip(&headers, ip("127.0.0.1"), true),
            ip("203.0.113.9")
        );
    }

    #[test]
    fn the_header_is_ignored_unless_it_is_trusted() {
        // Without the flag there is nothing in front, so the socket is the
        // only thing that cannot lie.
        let headers = forwarded("1.2.3.4");
        assert_eq!(
            caller_ip(&headers, ip("198.51.100.7"), false),
            ip("198.51.100.7")
        );
    }

    #[test]
    fn rubbish_falls_back_to_the_socket() {
        for value in ["", "not-an-ip", "1.2.3.4, ", ",,,"] {
            assert_eq!(
                caller_ip(&forwarded(value), ip("198.51.100.7"), true),
                ip("198.51.100.7"),
                "{value:?} should fall back"
            );
        }
        assert_eq!(
            caller_ip(&HeaderMap::new(), ip("198.51.100.7"), true),
            ip("198.51.100.7"),
            "an absent header should fall back"
        );
    }
}
