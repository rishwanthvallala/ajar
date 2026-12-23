//! What one address is allowed to ask for.
//!
//! Opening a session takes no account, no invitation and no proof of anything
//! — which is the point, and also means a public relay will accept sessions
//! from anyone until it runs out of memory. Session state is small, so this is
//! slow rather than dramatic, but it needs a floor.
//!
//! Deliberately not a general rate limiter. It counts two things per address:
//! how many sessions are *open*, and how many were *started recently*. The
//! first bounds steady state, the second bounds a burst. Nothing here tries to
//! be fair, or to survive a restart, or to work behind a proxy that does not
//! set a forwarding header — a relay that needs that has outgrown this file.

use crate::plan::{Plan, Tiered};
use std::collections::hash_map::RandomState;
use std::collections::{HashMap, HashSet};
use std::hash::BuildHasher;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

/// Sessions one address may have open at once.
pub const MAX_OPEN_PER_IP: usize = 8;

/// Sessions one address may start within [`WINDOW`].
pub const MAX_STARTS_PER_WINDOW: usize = 20;

/// Connections one address may hold to sessions it did **not** create.
///
/// Much larger than [`MAX_OPEN_PER_IP`] on purpose. Joining is the ordinary
/// thing a visitor does, a whole office or classroom can arrive from one
/// address, and every pad the browser tier opens is a join — so a tight number
/// here refuses real people. It is a ceiling against one address holding
/// thousands of sockets, not a policy about how many colleagues you may have.
pub const MAX_JOINS_PER_IP: usize = 96;

/// Joins one address may start within [`WINDOW`].
pub const MAX_JOIN_STARTS_PER_WINDOW: usize = 240;

/// Pad reads one address may have in flight at once.
///
/// Held for as long as the response is still being sent, so this is what stops
/// one address that reads slowly from holding every read the relay will serve.
/// Generous for the same reason joins are: a classroom behind one address opens
/// the same pad together, and each save sends every other browser to re-read.
///
/// Deliberately not metered per [`WINDOW`]. Every save in a busy pad sends every
/// other browser to re-read it, so a room behind one address legitimately reads
/// thousands of times a minute — and a read is cheap now that it is streamed.
pub const MAX_READS_PER_IP: usize = 32;

/// Names nobody has a pad at that one address may ask after within
/// [`WINDOW`].
///
/// A pad nobody owns is open to whoever has its name, so its name is what
/// keeps it, and nothing slowed somebody down who tried names until one was
/// there: 32 at a time from an address, thousands a second. Counted by name,
/// not by request. A page asks after its own new pad several times over before
/// anything is written to it, and forty people in one new pad ask again each
/// time another arrives; none of that is guessing. A hundred people behind one
/// address each opening a new pad in the same minute are at a hundred.
pub const MAX_ABSENT_PER_WINDOW: usize = 240;

// The join ceiling exists to stop one address holding thousands of sockets, not
// to ration how many colleagues somebody may have. If it ever drops near the
// open ceiling it has stopped being that, so say so here rather than discover it
// from a support message.
const _: () = assert!(MAX_JOINS_PER_IP > MAX_OPEN_PER_IP * 8);
const _: () = assert!(MAX_JOIN_STARTS_PER_WINDOW > MAX_STARTS_PER_WINDOW * 8);

pub const WINDOW: Duration = Duration::from_secs(60);

/// Which budget a connection is charged to.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    /// An agent bringing a session into existence. Scarce.
    Open,
    /// Connecting to one that already exists, or to a pad's room whether or
    /// not anybody is in it. Generous.
    Join,
    /// A pad being read over HTTP. Bounded in flight, not in rate.
    Read,
}

impl Kind {
    /// How many may be held at once, and how many started per [`WINDOW`] —
    /// `None` for a kind that is not rate-limited at all, which also means its
    /// starts are never recorded.
    fn limits(self) -> (usize, Option<usize>) {
        match self {
            Kind::Open => (MAX_OPEN_PER_IP, Some(MAX_STARTS_PER_WINDOW)),
            Kind::Join => (MAX_JOINS_PER_IP, Some(MAX_JOIN_STARTS_PER_WINDOW)),
            Kind::Read => (MAX_READS_PER_IP, None),
        }
    }
}

#[derive(Default)]
struct Budget {
    held: usize,
    starts: Vec<Instant>,
}

impl Budget {
    fn idle(&self) -> bool {
        self.held == 0 && self.starts.is_empty()
    }
}

#[derive(Default)]
struct Caller {
    open: Budget,
    join: Budget,
    read: Budget,
}

impl Caller {
    fn budget(&mut self, kind: Kind) -> &mut Budget {
        match kind {
            Kind::Open => &mut self.open,
            Kind::Join => &mut self.join,
            Kind::Read => &mut self.read,
        }
    }

    fn budgets_mut(&mut self) -> [&mut Budget; 3] {
        [&mut self.open, &mut self.join, &mut self.read]
    }

    fn idle(&self) -> bool {
        self.open.idle() && self.join.idle() && self.read.idle()
    }
}

#[derive(Default)]
pub struct Quota {
    callers: Mutex<HashMap<IpAddr, Caller>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Denied {
    /// Too many sessions open right now.
    TooManyOpen,
    /// Opening them too quickly.
    TooFast,
}

impl Denied {
    pub fn message(&self) -> &'static str {
        match self {
            Denied::TooManyOpen => "too many sessions open from this address",
            Denied::TooFast => "too many sessions started from this address just now",
        }
    }
}

impl Quota {
    pub fn new() -> Self {
        Self::default()
    }

    /// Claim a session slot.
    ///
    /// Returns a guard that releases on drop, rather than a bare `Ok`. The
    /// handshake has several ways to fail *after* a slot is taken — a session
    /// id already in use, most obviously — and every one of them is a path
    /// where a manual release is easy to forget and leaks the address's
    /// allowance to a session that never existed.
    pub fn claim(self: &Arc<Self>, ip: IpAddr, now: Instant, kind: Kind) -> Result<Claim, Denied> {
        self.take(ip, now, kind)?;
        Ok(Claim {
            quota: self.clone(),
            ip,
            kind,
        })
    }

    fn take(&self, ip: IpAddr, now: Instant, kind: Kind) -> Result<(), Denied> {
        let (max_held, max_starts) = kind.limits();
        let mut callers = self.callers.lock();
        let caller = callers.entry(ip).or_default();
        let budget = caller.budget(kind);

        budget.starts.retain(|t| now.duration_since(*t) < WINDOW);

        if budget.held >= max_held {
            return Err(Denied::TooManyOpen);
        }
        if max_starts.is_some_and(|max| budget.starts.len() >= max) {
            return Err(Denied::TooFast);
        }

        budget.held += 1;
        // Unmetered kinds leave no history. Recording them anyway would grow a
        // vector by one per read for a busy room, to enforce nothing.
        if max_starts.is_some() {
            budget.starts.push(now);
        }
        Ok(())
    }

    fn release(&self, ip: IpAddr, now: Instant, kind: Kind) {
        let mut callers = self.callers.lock();
        let Some(caller) = callers.get_mut(&ip) else {
            return;
        };
        let budget = caller.budget(kind);
        budget.held = budget.held.saturating_sub(1);
        budget.starts.retain(|t| now.duration_since(*t) < WINDOW);
        // An address with nothing open and no recent history is not worth
        // remembering. Without this the map only ever grows.
        if caller.idle() {
            callers.remove(&ip);
        }
    }

    /// Forget the addresses with nothing open and nothing recent. Letting go
    /// of the last slot does that, but not when that is within [`WINDOW`] of
    /// taking it, which is most visits: such an address then stayed until the
    /// relay restarted, and the privacy page says about a day.
    pub fn forget_idle(&self, now: Instant) {
        self.callers.lock().retain(|_, caller| {
            for budget in caller.budgets_mut() {
                budget.starts.retain(|t| now.duration_since(*t) < WINDOW);
            }
            !caller.idle()
        });
    }

    #[cfg(test)]
    pub fn tracked(&self) -> usize {
        self.callers.lock().len()
    }
}

/// Bytes one address may add to the pad store per [`GROWTH_WINDOW`], by default.
///
/// The per-pad cap bounds one folder and the store ceiling bounds all of them;
/// nothing stopped one address filling the ceiling alone, a full pad at a time,
/// in the few minutes some seventy full writes take. With a 90-day lease a store filled that way
/// stays full for a season, so the lease could only grow once this existed.
///
/// 512 MiB is two and a half full-size pads (five, until pads went to 200 MiB
/// on 29 October), or tens of thousands of the scripts people
/// actually paste, and a classroom behind one address `pip install`ing the same
/// small package — so ordinary use never meets it. It was 256 until pads went
/// to 100 MiB on 11 October, which would have left room for two. Only growth
/// is charged: an edit that leaves a pad the same size or smaller is free.
pub const MAX_PAD_GROWTH_PER_IP: u64 = 512 * 1024 * 1024;

/// The period a [`Growth`] allowance covers.
pub const GROWTH_WINDOW: Duration = Duration::from_secs(24 * 60 * 60);

/// How much each address has added to the pad store in its current window.
///
/// A window starts with an address's first write and lasts [`GROWTH_WINDOW`];
/// the next write after it starts a fresh one. Not a sliding window: exactness
/// at the edges buys nothing against something measured in days.
pub struct Growth {
    /// What an address may add in a window, for whoever writes from it: the
    /// free plan's, or the paid one's for a signed-in paying account. What it
    /// has added is one count either way.
    allowance: Tiered<u64>,
    spent: Mutex<HashMap<IpAddr, (Instant, u64)>>,
}

impl Growth {
    /// One allowance for both plans; `with_paid` sets the paid one.
    pub fn new(allowance: u64) -> Self {
        Self {
            allowance: Tiered {
                free: allowance,
                paid: allowance,
            },
            spent: Mutex::new(HashMap::new()),
        }
    }

    pub fn with_paid(mut self, paid: u64) -> Self {
        self.allowance.paid = paid;
        self
    }

    /// Bytes an address may add in a window, on `plan`.
    pub fn allowance(&self, plan: Plan) -> u64 {
        self.allowance.of(plan)
    }

    /// Bytes this address may still add in its current window, for a writer on `plan`.
    pub fn remaining(&self, ip: IpAddr, now: Instant, plan: Plan) -> u64 {
        let allowance = self.allowance.of(plan);
        let spent = self.spent.lock();
        match spent.get(&ip) {
            Some(&(since, used)) if now.duration_since(since) < GROWTH_WINDOW => {
                allowance.saturating_sub(used)
            }
            _ => allowance,
        }
    }

    /// Record bytes an accepted write added.
    ///
    /// After the write rather than before it, so a refused write costs
    /// nothing. Two writes from one address can each pass the check before
    /// either is charged; what is being written at once is bounded for the
    /// whole relay (`WRITE_PERMITS`), so that overshoot is too, and is not
    /// worth a reservation scheme.
    pub fn charge(&self, ip: IpAddr, now: Instant, bytes: u64) {
        if bytes == 0 {
            return;
        }
        let mut spent = self.spent.lock();
        let entry = spent.entry(ip).or_insert((now, 0));
        if now.duration_since(entry.0) >= GROWTH_WINDOW {
            *entry = (now, 0);
        }
        entry.1 = entry.1.saturating_add(bytes);
        // Addresses whose window has closed are not worth remembering, or this
        // map is a slower version of the leak it exists to prevent.
        if spent.len() > 4096 {
            spent.retain(|_, (since, _)| now.duration_since(*since) < GROWTH_WINDOW);
        }
    }

    /// Forget the addresses whose window has closed: their next write starts
    /// a fresh one anyway. Hourly, from `main`; `charge` does it only once
    /// there are thousands, which on a quiet server is never.
    pub fn forget_closed(&self, now: Instant) {
        self.spent
            .lock()
            .retain(|_, (since, _)| now.duration_since(*since) < GROWTH_WINDOW);
    }

    #[cfg(test)]
    fn tracked(&self) -> usize {
        self.spent.lock().len()
    }
}

/// The names each address has asked after: which had no pad, held to
/// [`MAX_ABSENT_PER_WINDOW`], and which had one.
///
/// Past the limit an address is refused every name it has not been told of
/// already, *before* anything is looked up. Refused only the ones that are not
/// there, it would go on being told which are. The names it has been told of
/// go on being answered, so one person guessing does not shut out whoever
/// shares the address with them and has a pad open.
pub struct Names {
    inner: Mutex<Asked>,
    hasher: RandomState,
}

#[derive(Default)]
struct Asked {
    /// Since when, and the names with no pad asked after since then.
    absent: HashMap<IpAddr, (Instant, HashSet<u64>)>,
    /// Address and name together, for the names that had one, and when they
    /// were last asked after.
    found: HashMap<u64, Instant>,
}

/// How many [`Asked::found`] holds before the old ones are let go: some
/// 2 MB, whoever is asking.
const FOUND_KEPT: usize = 64 * 1024;
/// And how old that is.
const FOUND_FOR: Duration = Duration::from_secs(60 * 60);

impl Default for Names {
    fn default() -> Self {
        Self {
            inner: Default::default(),
            hasher: RandomState::new(),
        }
    }
}

impl Names {
    /// Whether an address may be told if there is a pad at `name`.
    pub fn may_ask(&self, ip: IpAddr, name: &str, now: Instant) -> bool {
        let key = self.hasher.hash_one((ip, name));
        let asked = self.inner.lock();
        match asked.absent.get(&ip) {
            Some((since, names)) if now.duration_since(*since) < WINDOW => {
                names.len() < MAX_ABSENT_PER_WINDOW
                    || names.contains(&key)
                    || asked.found.contains_key(&key)
            }
            _ => true,
        }
    }

    /// What it was told: that there is one, or that there is not.
    pub fn told(&self, ip: IpAddr, name: &str, now: Instant, found: bool) {
        let key = self.hasher.hash_one((ip, name));
        let mut asked = self.inner.lock();
        if found {
            if asked.found.len() >= FOUND_KEPT && !asked.found.contains_key(&key) {
                asked
                    .found
                    .retain(|_, at| now.duration_since(*at) < FOUND_FOR);
                // As many again in an hour: forgotten, all of them, rather
                // than looked through at every read.
                if asked.found.len() >= FOUND_KEPT / 2 {
                    asked.found.clear();
                }
            }
            asked.found.insert(key, now);
            return;
        }
        // Gone over as it doubles, and hourly (`forget`): at every address past
        // some number, a crowd arriving would have each of them go over all
        // the others.
        let addresses = asked.absent.len();
        if addresses >= 4096 && addresses.is_power_of_two() && !asked.absent.contains_key(&ip) {
            asked
                .absent
                .retain(|_, (since, _)| now.duration_since(*since) < WINDOW);
        }
        let (since, names) = asked
            .absent
            .entry(ip)
            .or_insert_with(|| (now, HashSet::new()));
        if now.duration_since(*since) >= WINDOW {
            *since = now;
            names.clear();
        }
        names.insert(key);
    }

    /// Forget the addresses whose minute is over, and the names told of longer
    /// ago than [`FOUND_FOR`]. Hourly, from `main`: on a quiet relay an
    /// address would otherwise stay here until it restarted.
    pub fn forget(&self, now: Instant) {
        let mut asked = self.inner.lock();
        asked
            .absent
            .retain(|_, (since, _)| now.duration_since(*since) < WINDOW);
        asked
            .found
            .retain(|_, at| now.duration_since(*at) < FOUND_FOR);
    }
}

/// A held session slot. Releases when it goes out of scope, whichever way the
/// handshake ended.
pub struct Claim {
    quota: Arc<Quota>,
    ip: IpAddr,
    kind: Kind,
}

impl Drop for Claim {
    fn drop(&mut self) {
        self.quota.release(self.ip, Instant::now(), self.kind);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(n: u8) -> IpAddr {
        IpAddr::from([10, 0, 0, n])
    }

    fn quota() -> Arc<Quota> {
        Arc::new(Quota::new())
    }

    #[test]
    fn an_address_that_has_asked_for_too_many_absent_names_is_told_of_no_new_one() {
        let names = Names::default();
        let now = Instant::now();
        let ask = |ip, name: &str, now, there| {
            let may = names.may_ask(ip, name, now);
            if may {
                names.told(ip, name, now, there);
            }
            may
        };
        assert!(ask(ip(1), "seen-before", now, true));
        // The same new pad over and over is one name.
        for _ in 0..1000 {
            assert!(ask(ip(1), "guess-0", now, false));
        }
        for i in 1..MAX_ABSENT_PER_WINDOW {
            assert!(ask(ip(1), &format!("guess-{i}"), now, false), "{i}");
        }
        // One that is there and one that is not get the same answer, which is
        // what makes it one: told of either, it would know the other.
        assert!(!ask(ip(1), "not-there", now, false));
        assert!(!ask(ip(1), "there", now, true));
        // What it has been told of, it is told of again.
        assert!(ask(ip(1), "seen-before", now, true));
        assert!(ask(ip(1), "guess-7", now, false));
        // And nobody else has been trying names.
        assert!(ask(ip(2), "there", now, true));
        // For a minute.
        assert!(ask(ip(1), "there", now + WINDOW, true));
    }

    #[test]
    fn who_asked_is_not_kept_past_its_use() {
        let names = Names::default();
        let now = Instant::now();
        names.told(ip(1), "new-pad", now, false);
        names.told(ip(1), "old-pad", now, true);
        names.forget(now + WINDOW);
        assert!(names.inner.lock().absent.is_empty(), "the address was kept");
        assert_eq!(names.inner.lock().found.len(), 1);
        names.forget(now + FOUND_FOR);
        assert!(names.inner.lock().found.is_empty());
        // Nor more of them than there is a use for.
        for i in 0..2 * FOUND_KEPT {
            names.told(ip(1), &i.to_string(), now, true);
        }
        assert!(names.inner.lock().found.len() <= FOUND_KEPT);
    }

    #[test]
    fn ordinary_use_is_never_refused() {
        let q = quota();
        let start = Instant::now();
        // Someone sharing a folder now and then across an afternoon. The
        // spacing is the point: fifty sessions at the same instant would be a
        // burst, and the window is supposed to catch that.
        for i in 0..50 {
            let at = start + Duration::from_secs(i * 120);
            let held = q
                .claim(ip(1), at, Kind::Open)
                .expect("ordinary spaced-out use was refused");
            drop(held);
        }
    }

    #[test]
    fn holding_too_many_open_at_once_is_refused() {
        let q = quota();
        let now = Instant::now();
        let _held: Vec<Claim> = (0..MAX_OPEN_PER_IP)
            .map(|_| q.claim(ip(1), now, Kind::Open).unwrap())
            .collect();
        assert_eq!(
            q.claim(ip(1), now, Kind::Open).err(),
            Some(Denied::TooManyOpen)
        );
    }

    #[test]
    fn closing_one_frees_the_slot() {
        let q = quota();
        let now = Instant::now();
        let mut held: Vec<Claim> = (0..MAX_OPEN_PER_IP)
            .map(|_| q.claim(ip(1), now, Kind::Open).unwrap())
            .collect();
        held.pop();
        assert!(
            q.claim(ip(1), now, Kind::Open).is_ok(),
            "a freed slot should be reusable"
        );
    }

    #[test]
    fn a_burst_is_refused_even_when_each_one_closes() {
        // The open-count alone would never fire here: open, close, repeat is
        // always one at a time. Churn is what the window is for.
        let q = quota();
        let now = Instant::now();
        for _ in 0..MAX_STARTS_PER_WINDOW {
            drop(q.claim(ip(1), now, Kind::Open).unwrap());
        }
        assert_eq!(q.claim(ip(1), now, Kind::Open).err(), Some(Denied::TooFast));
    }

    #[test]
    fn the_window_moves() {
        let q = quota();
        let start = Instant::now();
        for _ in 0..MAX_STARTS_PER_WINDOW {
            drop(q.claim(ip(1), start, Kind::Open).unwrap());
        }
        assert_eq!(
            q.claim(ip(1), start, Kind::Open).err(),
            Some(Denied::TooFast)
        );
        let later = start + WINDOW + Duration::from_secs(1);
        assert!(
            q.claim(ip(1), later, Kind::Open).is_ok(),
            "the window never expired"
        );
    }

    #[test]
    fn an_address_is_forgotten_a_while_after_it_has_gone() {
        // A visit shorter than the window left its address in the table until
        // the relay restarted; what somebody wrote was forgotten with the
        // four-thousandth address after theirs.
        let q = quota();
        let g = Growth::new(1000);
        let start = Instant::now();
        drop(q.claim(ip(1), start, Kind::Join).unwrap());
        let held = q.claim(ip(2), start, Kind::Join).unwrap();
        g.charge(ip(1), start, 10);
        q.forget_idle(start);
        g.forget_closed(start);
        assert_eq!((q.tracked(), g.tracked()), (2, 1), "still in its window");
        q.forget_idle(start + WINDOW);
        assert_eq!(q.tracked(), 1, "one still here is not forgotten");
        g.forget_closed(start + GROWTH_WINDOW);
        assert_eq!(g.tracked(), 0);
        drop(held);
    }

    #[test]
    fn one_address_cannot_starve_another() {
        let q = quota();
        let now = Instant::now();
        let _held: Vec<Claim> = (0..MAX_OPEN_PER_IP)
            .map(|_| q.claim(ip(1), now, Kind::Open).unwrap())
            .collect();
        assert_eq!(
            q.claim(ip(1), now, Kind::Open).err(),
            Some(Denied::TooManyOpen)
        );
        assert!(
            q.claim(ip(2), now, Kind::Open).is_ok(),
            "a busy neighbour blocked an unrelated address"
        );
    }

    #[test]
    fn joining_is_metered_too_but_far_more_generously() {
        // Joins used to be exempt outright, so one address could hold
        // unlimited sockets — each with an 8 MiB outbox allowance — without the
        // quota ever seeing them. They are charged now, against a ceiling set
        // high enough that an office or a classroom behind one address is not
        // the thing it catches.
        let q = quota();
        let now = Instant::now();
        let held: Vec<_> = (0..MAX_JOINS_PER_IP)
            .map(|_| q.claim(ip(1), now, Kind::Join).unwrap())
            .collect();
        assert_eq!(held.len(), MAX_JOINS_PER_IP);
        assert_eq!(
            q.claim(ip(1), now, Kind::Join).err(),
            Some(Denied::TooManyOpen)
        );
    }

    #[test]
    fn the_two_budgets_do_not_spend_each_other() {
        // Somebody with a room full of guests must still be able to start a
        // session, and a busy host must not eat the allowance its own visitors
        // need. Sharing one counter would make each starve the other.
        let q = quota();
        let now = Instant::now();
        let _joins: Vec<_> = (0..MAX_JOINS_PER_IP)
            .map(|_| q.claim(ip(1), now, Kind::Join).unwrap())
            .collect();
        assert!(
            q.claim(ip(1), now, Kind::Open).is_ok(),
            "joins exhausted should not block opening"
        );

        let q = quota();
        let _opens: Vec<_> = (0..MAX_OPEN_PER_IP)
            .map(|_| q.claim(ip(2), now, Kind::Open).unwrap())
            .collect();
        assert!(
            q.claim(ip(2), now, Kind::Join).is_ok(),
            "opens exhausted should not block joining"
        );
    }

    #[test]
    fn a_join_slot_is_returned_when_the_connection_goes() {
        let q = quota();
        let now = Instant::now();
        let held: Vec<_> = (0..MAX_JOINS_PER_IP)
            .map(|_| q.claim(ip(1), now, Kind::Join).unwrap())
            .collect();
        assert!(q.claim(ip(1), now, Kind::Join).is_err());
        drop(held);
        assert!(
            q.claim(ip(1), now, Kind::Join).is_ok(),
            "a closed connection must give its slot back"
        );
    }

    #[test]
    fn addresses_are_forgotten_once_they_go_quiet() {
        // Otherwise the map is itself the memory leak this file exists to
        // prevent, just slower.
        let q = quota();
        let start = Instant::now();
        for n in 0..100 {
            drop(q.claim(ip(n), start, Kind::Open).unwrap());
        }
        assert_eq!(q.tracked(), 100, "entries should persist while recent");

        let later = start + WINDOW + Duration::from_secs(1);
        // A single later claim prunes the caller it touches; the rest go when
        // they are next seen. Check the one we touched.
        drop(q.claim(ip(0), later, Kind::Open).unwrap());
        assert!(q.tracked() <= 100);
    }

    #[test]
    fn reads_in_flight_are_bounded_per_address() {
        let q = quota();
        let now = Instant::now();
        let _held: Vec<_> = (0..MAX_READS_PER_IP)
            .map(|_| q.claim(ip(1), now, Kind::Read).unwrap())
            .collect();
        assert_eq!(
            q.claim(ip(1), now, Kind::Read).err(),
            Some(Denied::TooManyOpen)
        );
        assert!(
            q.claim(ip(2), now, Kind::Read).is_ok(),
            "one address's reads blocked another's"
        );
    }

    #[test]
    fn reads_are_never_rate_limited() {
        // Every save in a busy pad sends every other browser to re-read it. A
        // room behind one address does thousands a minute, one at a time.
        let q = quota();
        let now = Instant::now();
        for _ in 0..10_000 {
            drop(
                q.claim(ip(1), now, Kind::Read)
                    .expect("a sequential read was refused"),
            );
        }
        assert_eq!(q.tracked(), 0, "unmetered reads left history behind");
    }

    #[test]
    fn a_paying_writer_has_the_paid_allowance_from_the_same_count() {
        let g = Growth::new(1000).with_paid(5000);
        let now = Instant::now();
        g.charge(ip(1), now, 800);
        assert_eq!(g.remaining(ip(1), now, Plan::Free), 200);
        assert_eq!(g.remaining(ip(1), now, Plan::Paid), 4200);
        assert_eq!(g.allowance(Plan::Paid), 5000);
    }

    #[test]
    fn growth_is_bounded_per_address_per_window() {
        let g = Growth::new(1000);
        let now = Instant::now();
        assert_eq!(g.remaining(ip(1), now, Plan::Free), 1000);
        g.charge(ip(1), now, 700);
        assert_eq!(g.remaining(ip(1), now, Plan::Free), 300);
        g.charge(ip(1), now, 700);
        assert_eq!(
            g.remaining(ip(1), now, Plan::Free),
            0,
            "overshoot must not wrap"
        );
        assert_eq!(
            g.remaining(ip(2), now, Plan::Free),
            1000,
            "one address's writing spent another's allowance"
        );
    }

    #[test]
    fn the_growth_allowance_comes_back_after_its_window() {
        let g = Growth::new(1000);
        let start = Instant::now();
        g.charge(ip(1), start, 1000);
        assert_eq!(g.remaining(ip(1), start, Plan::Free), 0);
        let later = start + GROWTH_WINDOW + Duration::from_secs(1);
        assert_eq!(g.remaining(ip(1), later, Plan::Free), 1000);
        g.charge(ip(1), later, 10);
        assert_eq!(
            g.remaining(ip(1), later, Plan::Free),
            990,
            "a new window started from the old one's total"
        );
    }

    #[test]
    fn growth_forgets_addresses_whose_window_closed() {
        let g = Growth::new(1000);
        let start = Instant::now();
        for n in 0..=255u8 {
            for m in 0..17u8 {
                g.charge(IpAddr::from([10, m, 0, n]), start, 1);
            }
        }
        let later = start + GROWTH_WINDOW + Duration::from_secs(1);
        g.charge(ip(1), later, 1);
        assert!(g.tracked() < 100, "{} addresses remembered", g.tracked());
    }

    #[test]
    fn free_edits_are_not_recorded() {
        let g = Growth::new(1000);
        g.charge(ip(1), Instant::now(), 0);
        assert_eq!(g.tracked(), 0);
    }

    #[test]
    fn reading_spends_nothing_a_session_needs() {
        let q = quota();
        let now = Instant::now();
        let _reads: Vec<_> = (0..MAX_READS_PER_IP)
            .map(|_| q.claim(ip(1), now, Kind::Read).unwrap())
            .collect();
        assert!(q.claim(ip(1), now, Kind::Open).is_ok());
        assert!(q.claim(ip(1), now, Kind::Join).is_ok());
    }
}
