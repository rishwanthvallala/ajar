//! x86-64 machine code to WebAssembly modules. docs/dev/x86.md says why and how.

mod emit;
mod func;
mod region;
mod wasm;

use emit::{Guard, COMMON, FIRST, MULHS};
pub use region::Bytes;
use std::collections::{HashMap, HashSet};
use wasm::*;

#[derive(Clone, Copy, PartialEq)]
enum Is { Named, Asked, Made }

/// What has been translated of one program, and where each function is in its table.
#[derive(Default)]
pub struct Translator {
    slots: HashMap<u32, (u32, Is)>,
    next: u32,
    /// Functions that whoever calls them asks for the flags.
    keeps: HashSet<u32>,
    /// By function: where else than at its beginning it is come to, in that order.
    middles: HashMap<u32, Vec<u32>>,
    /// Of code the program wrote: where each function's is, and how many are in each 64 bytes.
    own: HashMap<u32, Vec<(u32, u32)>>,
    within: HashMap<u32, Vec<u32>>,
    /// 64 bytes whose code is not what it was: a bit for each eight of them that has some.
    pub changed: Vec<(u32, u8)>,
    /// Functions that are no more, since this was last asked for.
    pub dead: Vec<u32>,
    pub guard: Guard,
    /// Say in each module where its functions come from: for a profile.
    pub names: bool,
    /// Instructions read, functions made and bytes written.
    pub counts: [u32; 3],
    /// Of the last module: how many functions it has, whether one of them is in place of another that was
    /// there, and all it puts in the table, those first and then the stand-ins.
    pub placed: Vec<u32>,
    again: bool,
}

struct Naming<'a> {
    t: &'a mut Translator,
    here: &'a HashMap<u32, u32>,
    /// What is called that is not in here. A thread may have this module and not the one that has those:
    /// each has a stand-in for it, that gives way to what is there.
    new: &'a mut Vec<(u32, u32)>,
    seen: &'a mut HashSet<u32>,
}

impl func::Names for Naming<'_> {
    fn slot(&mut self, at: u32) -> u32 {
        let (slot, is) = self.t.slot(at);
        if is == Is::Named { self.t.slots.insert(at, (slot, Is::Asked)); }
        if self.seen.insert(at) { self.new.push((at, slot)) }
        slot
    }
    fn here(&self, at: u32) -> Option<u32> { self.here.get(&at).copied() }
}

impl Translator {
    pub fn new() -> Self { Translator { next: 1, ..Default::default() } }

    fn slot(&mut self, at: u32) -> (u32, Is) {
        let next = &mut self.next;
        *self.slots.entry(at).or_insert_with(|| { *next += 1; (*next - 1, Is::Named) })
    }
    /// Where the function at `at` is in the table, and whether it is there.
    pub fn place(&mut self, at: u32) -> (u32, bool) { let (s, is) = self.slot(at); (s, is == Is::Made) }
    pub fn size(&self) -> u32 { self.next }

    /// A module with the function at `entry` and up to `more` of those it calls.
    pub fn module(&mut self, mem: &mut dyn Bytes, entry: u32, more: usize, jit: bool) -> Vec<u8> {
        // Alone, so that it can be thrown away alone
        let more = if jit { 0 } else { more };
        let mut regions = vec![self.find(mem, entry)];
        let mut here = HashMap::from([(entry, FIRST)]);
        let mut k = 0;
        while k < regions.len() {
            let calls: Vec<u32> = regions[k].blocks.iter().filter_map(|b| match b.end { region::End::Call { to, .. } => Some(to), _ => None }).collect();
            for to in calls {
                if regions.len() > more || here.contains_key(&to) || self.slot(to).1 == Is::Made { continue }
                here.insert(to, FIRST + regions.len() as u32);
                regions.push(self.find(mem, to));
            }
            k += 1;
        }
        // One that is there already is made again, if its flags were not kept
        let mut k = 0;
        while k < regions.len() && !jit {
            let asks: Vec<u32> = regions[k].asks().collect();
            for to in asks { self.keep_flags(mem, to, &mut regions, &mut here) }
            if self.keeps.contains(&regions[k].entry) { for to in regions[k].keep() { self.keep_flags(mem, to, &mut regions, &mut here) } }
            k += 1;
        }
        for r in &mut regions { if self.keeps.contains(&r.entry) { r.keep(); } }
        let (mut new, mut seen) = (Vec::new(), HashSet::new());
        let none = HashMap::new();
        let mut code: Vec<Vec<u8>> = vec![high_unsigned(), high_signed()];
        let mut places: Vec<(u32, u32)> = Vec::new();
        for r in &regions {
            let f = func::translate(mem, jit, if self.guard == Guard::Made && !jit { Guard::None } else { self.guard }, r, &mut Naming { t: self, here: if jit { &none } else { &here }, new: &mut new, seen: &mut seen });
            code.push(f.body);
            self.counts[0] += r.instructions as u32;
        }
        self.counts[1] += regions.len() as u32;
        for (n, r) in regions.iter().enumerate() {
            let slot = self.slot(r.entry).0;
            self.slots.insert(r.entry, (slot, Is::Made));
            places.push((slot, FIRST + n as u32));
            if jit { self.keep(r) }
        }
        // What is named and not here yet: made when it is first called
        for (at, slot) in new {
            if regions.iter().any(|r| r.entry == at) { continue }
            places.push((slot, FIRST + (code.len() - 2) as u32));
            code.push(stand_in(at, slot));
        }
        self.placed = vec![regions.len() as u32, std::mem::take(&mut self.again) as u32];
        self.placed.extend(places.iter().map(|p| p.0));
        let mut m = write(&code, &places, self.guard == Guard::All);
        if self.names {
            named(&mut m, &regions.iter().map(|r| r.entry).collect::<Vec<_>>(), jit)
        }
        self.counts[2] += m.len() as u32;
        m
    }

    /// How much of the function at `at` to have. One that is come to in its middle, by a loop that went round often or
    /// a jump from where it was cut off, has a smaller share each time: of a long one there may
    /// be hundreds, and nearly all of it in every one.
    fn most(&mut self, mem: &mut dyn Bytes, at: u32) -> usize {
        match region::bounds(mem, at) {
            None => region::MOST_UNBOUND,
            Some((from, _)) if from == at => region::MOST,
            Some((from, _)) => {
                let list = self.middles.entry(from).or_default();
                let n = list.iter().position(|x| *x == at).unwrap_or_else(|| { list.push(at); list.len() - 1 });
                (region::MOST_UNBOUND / (n + 1)).max(1000)
            }
        }
    }
    fn find(&mut self, mem: &mut dyn Bytes, at: u32) -> region::Region { let most = self.most(mem, at); region::find(mem, at, most) }

    fn keep_flags(&mut self, mem: &mut dyn Bytes, at: u32, regions: &mut Vec<region::Region>, here: &mut HashMap<u32, u32>) {
        if !self.keeps.insert(at) || here.contains_key(&at) || self.slot(at).1 != Is::Made { return }
        here.insert(at, FIRST + regions.len() as u32);
        regions.push(self.find(mem, at));
        self.again = true;
    }

    /// What an earlier translator's `pack` had, and where.
    pub fn learn(&mut self, at: u32, slot: u32, made: bool) {
        self.slots.insert(at, (slot, if made { Is::Made } else { Is::Asked }));
        self.next = self.next.max(slot + 1);
    }
    /// To be in `pack` too, though nobody asked for it here.
    pub fn want(&mut self, at: u32) { let slot = self.slot(at).0; self.slots.insert(at, (slot, Is::Made)); }
    /// These 64 KB are not what they were: what is there now has other places.
    pub fn forget(&mut self, high: u32) { self.slots.retain(|a, _| a >> 16 != high) }

    /// Everything that came from files, as one module: what a page would be sent. Those
    /// that are only named have their stand-ins in it.
    pub fn pack(&mut self, mem: &mut dyn Bytes) -> Vec<u8> {
        self.drop(|_| true, None);
        let mut made: Vec<u32> = self.slots.iter().filter(|(_, s)| s.1 == Is::Made).map(|(a, _)| *a).collect();
        // Those that were first asked for first have most
        made.sort_unstable_by_key(|a| self.slots[a].0);
        self.middles.clear();
        for &a in &made { self.most(mem, a); }
        made.sort_unstable();
        let here: HashMap<u32, u32> = made.iter().enumerate().map(|(n, a)| (*a, FIRST + n as u32)).collect();
        let mut seen = HashSet::new();
        let (mut new, mut code, mut places) = (Vec::new(), vec![high_unsigned(), high_signed()], Vec::new());
        // Read twice, and not kept between: of a large program it would be gigabytes
        let mut on: HashMap<u32, Vec<u32>> = HashMap::new();
        for &a in &made { let mut r = self.find(mem, a); self.keeps.extend(r.asks()); on.insert(a, r.keep()); }
        let mut more: Vec<u32> = self.keeps.iter().copied().collect();
        while let Some(a) = more.pop() { for &to in on.get(&a).into_iter().flatten() { if self.keeps.insert(to) { more.push(to) } } }
        for &a in &made {
            let mut r = self.find(mem, a);
            if self.keeps.contains(&a) { r.keep(); }
            code.push(func::translate(mem, false, if self.guard == Guard::Made { Guard::None } else { self.guard }, &r, &mut Naming { t: self, here: &here, new: &mut new, seen: &mut seen }).body);
            places.push((self.slot(a).0, here[&a]));
        }
        let rest: Vec<(u32, u32)> = self.slots.iter().filter(|(_, s)| s.1 != Is::Made).map(|(a, s)| (*a, s.0)).collect();
        for (at, slot) in rest {
            self.slots.insert(at, (slot, Is::Asked));
            places.push((slot, FIRST + (code.len() - 2) as u32));
            code.push(stand_in(at, slot));
        }
        let mut m = write(&code, &places, self.guard == Guard::All);
        if self.names { named(&mut m, &made, false) }
        m
    }
    fn keep(&mut self, r: &region::Region) {
        for &(a, b) in &r.spans {
            for g in a >> 6..=(b - 1) >> 6 {
                let v = self.within.entry(g).or_default();
                if !v.contains(&r.entry) { v.push(r.entry) }
            }
        }
        self.own.insert(r.entry, r.spans.clone());
        self.look(r.spans.iter().copied());
    }
    /// Which eights of these have code, now that it has changed.
    fn look(&mut self, spans: impl Iterator<Item = (u32, u32)>) {
        let mut all: Vec<u32> = spans.flat_map(|(a, b)| a >> 6..=(b - 1) >> 6).collect();
        all.sort_unstable();
        all.dedup();
        for g in all {
            let mut bits = 0;
            for &(a, b) in self.within.get(&g).into_iter().flatten().flat_map(|e| &self.own[e]) {
                let (a, b) = (a.max(g << 6), (b - 1).min((g << 6) + 63));
                if a <= b { for k in (a & 63) >> 3..=(b & 63) >> 3 { bits |= 1 << k } }
            }
            self.changed.push((g, bits));
        }
    }
    /// The program wrote here: a module that puts stand-ins where functions were made
    /// of what is no more, or nothing if there were none.
    pub fn wrote(&mut self, at: u32, len: u32) -> Option<Vec<u8>> {
        self.drop(|s| s.0 < at + len && at < s.1, Some((at >> 6, (at + len - 1) >> 6)))
    }
    fn drop(&mut self, hit: impl Fn((u32, u32)) -> bool, near: Option<(u32, u32)>) -> Option<Vec<u8>> {
        let mut gone: Vec<u32> = match near {
            Some((a, b)) => (a..=b).filter_map(|g| self.within.get(&g)).flatten().copied().collect(),
            None => self.own.keys().copied().collect(),
        };
        gone.sort_unstable();
        gone.dedup();
        gone.retain(|e| self.own[e].iter().any(|&s| hit(s)));
        if gone.is_empty() { return None }
        let mut code = vec![high_unsigned(), high_signed()];
        let mut places = Vec::new();
        let mut spans = Vec::new();
        for e in gone {
            for (a, b) in self.own.remove(&e).unwrap() {
                spans.push((a, b));
                for g in a >> 6..=(b - 1) >> 6 {
                    let Some(v) = self.within.get_mut(&g) else { continue };
                    v.retain(|x| *x != e);
                    if v.is_empty() { self.within.remove(&g); }
                }
            }
            let slot = self.slot(e).0;
            self.slots.insert(e, (slot, Is::Asked));
            self.dead.push(e);
            places.push((slot, FIRST + (code.len() - 2) as u32));
            code.push(stand_in(e, slot));
        }
        self.look(spans.into_iter());
        self.placed = vec![places.len() as u32, 1];
        self.placed.extend(places.iter().map(|p| p.0));
        Some(write(&code, &places, self.guard == Guard::All))
    }
}

/// Says where a module's functions come from, for whoever reads a profile.
fn named(m: &mut Vec<u8>, entries: &[u32], jit: bool) {
    let mut list = Vec::new();
    uleb(&mut list, entries.len() as u64);
    for (n, e) in entries.iter().enumerate() {
        uleb(&mut list, FIRST as u64 + n as u64);
        name(&mut list, &format!("{}{e:x}", if jit { "jit_" } else { "at_" }));
    }
    let mut s = Vec::new();
    name(&mut s, "name");
    s.push(1);
    uleb(&mut s, list.len() as u64);
    s.extend(list);
    section(m, 0, &s);
}

/// What is where a function is going to be: it asks for that, and goes on to it.
fn stand_in(at: u32, slot: u32) -> Vec<u8> {
    let mut c = Code::default();
    c.i32(at as i32).opn(0x10, emit::MISS).get(0).get(1).i32(slot as i32).op(0x13).op(0).op(0).end();
    let mut body = vec![0];
    body.extend(c.0);
    body
}

fn write(code: &[Vec<u8>], places: &[(u32, u32)], guard: bool) -> Vec<u8> {
    let mut m = b"\0asm\x01\0\0\0".to_vec();
    let types: [(&[u8], &[u8]); 6] = [(&[I32, I32], &[I32]), (&[I32, I32], &[I32]), (&[I32, I32, I32, I32], &[I32]), (&[I64, I64], &[I64]), (&[I32], &[]), (&[I32, I32], &[])];
    let mut s = vec![types.len() as u8];
    for (p, r) in types { s.push(0x60); s.push(p.len() as u8); s.extend(p); s.push(r.len() as u8); s.extend(r) }
    section(&mut m, 1, &s);
    let mut s = vec![8 + guard as u8];
    for (n, k) in [("miss", 4u8), ("find", 1), ("syscall", 1), ("stop", 1), ("help", 2), ("wrote", 5)] { name(&mut s, "e"); name(&mut s, n); s.extend([0, k]) }
    name(&mut s, "e"); name(&mut s, "m"); s.extend([2, 3, 0]); uleb(&mut s, 65536);
    if guard { name(&mut s, "e"); name(&mut s, "n"); s.extend([2, 3, 1]); uleb(&mut s, (COMMON.wrapping_neg() >> 16) as u64); }
    name(&mut s, "e"); name(&mut s, "t"); s.extend([1, 0x70, 0, 0]);
    section(&mut m, 2, &s);
    let mut s = Vec::new();
    uleb(&mut s, code.len() as u64);
    for n in 0..code.len() { s.push(if (n as u32) < FIRST - MULHS + 1 { 3 } else { 0 }) }
    section(&mut m, 3, &s);
    let mut s = Vec::new();
    uleb(&mut s, places.len() as u64);
    for (slot, f) in places { s.push(0); s.push(0x41); sleb(&mut s, *slot as i64); s.push(0x0b); s.push(1); uleb(&mut s, *f as u64) }
    section(&mut m, 9, &s);
    let mut s = Vec::new();
    uleb(&mut s, code.len() as u64);
    for c in code { uleb(&mut s, c.len() as u64); s.extend_from_slice(c) }
    section(&mut m, 10, &s);
    m
}

fn high_unsigned() -> Vec<u8> {
    let mut c = Code::default();
    const M: i64 = 0xffffffff;
    // Four products of halves; 2 and 3 are the ones in the middle
    c.get(0).i64(M).op(0x83).get(1).i64(32).op(0x88).op(0x7e).set(2);
    c.get(0).i64(32).op(0x88).get(1).i64(M).op(0x83).op(0x7e).set(3);
    c.get(0).i64(M).op(0x83).get(1).i64(M).op(0x83).op(0x7e).i64(32).op(0x88).get(2).i64(M).op(0x83).op(0x7c).get(3).i64(M).op(0x83).op(0x7c).i64(32).op(0x88);
    c.get(2).i64(32).op(0x88).op(0x7c).get(3).i64(32).op(0x88).op(0x7c).get(0).i64(32).op(0x88).get(1).i64(32).op(0x88).op(0x7e).op(0x7c).end();
    let mut b = vec![1, 2, I64];
    b.extend(c.0);
    b
}
fn high_signed() -> Vec<u8> {
    let mut c = Code::default();
    c.get(0).get(1).opn(0x10, emit::MULHU).get(0).i64(63).op(0x87).get(1).op(0x83).op(0x7d).get(1).i64(63).op(0x87).get(0).op(0x83).op(0x7d).end();
    let mut b = vec![0];
    b.extend(c.0);
    b
}

/// For JavaScript: one translator to an instance, which brings `fetch`.
#[cfg(target_arch = "wasm32")]
mod js {
    use super::*;
    use std::cell::RefCell;

    #[link(wasm_import_module = "e")]
    extern "C" {
        fn fetch(at: u32, to: *mut u8, len: u32) -> u32;
        fn mark(granule: u32, on: u32);
        fn dead(at: u32);
        fn known(at: u32, slot: u32, made: u32);
    }

    /// The program's memory, a page at a time; some are kept, for it is read here and there.
    struct Program { pages: Box<[(u32, usize, [u8; 4096]); 16]> }
    impl Program {
        fn new() -> Self { Program { pages: Box::new([(u32::MAX, 0, [0; 4096]); 16]) } }
        fn page(&mut self, page: u32) -> &(u32, usize, [u8; 4096]) {
            let p = &mut self.pages[page as usize & 15];
            if p.0 != page { p.1 = unsafe { fetch(page << 12, p.2.as_mut_ptr(), 4096) } as usize; p.0 = page }
            p
        }
    }
    impl Bytes for Program {
        fn read(&mut self, at: u32, out: &mut [u8]) -> usize {
            for (n, b) in out.iter_mut().enumerate() {
                let a = at.wrapping_add(n as u32);
                let p = self.page(a >> 12);
                let k = a as usize & 4095;
                if k >= p.1 { return n }
                *b = p.2[k];
            }
            out.len()
        }
    }
    thread_local! {
        static T: RefCell<Translator> = RefCell::new(Translator::new());
        static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }
    /// Its length; `out` is where it is.
    #[no_mangle]
    pub extern "C" fn translate(at: u32, more: u32, jit: u32) -> u32 {
        let mut p = Program::new();
        let m = T.with_borrow_mut(|t| t.module(&mut p, at, more as usize, jit != 0));
        done(m)
    }
    fn done(m: Vec<u8>) -> u32 {
        for (g, on) in T.with_borrow_mut(|t| std::mem::take(&mut t.changed)) { unsafe { mark(g, on as u32) } }
        for at in T.with_borrow_mut(|t| std::mem::take(&mut t.dead)) { unsafe { dead(at) } }
        let n = m.len() as u32;
        OUT.set(m);
        n
    }
    /// The program wrote over what it had written: 0 if none of it was translated.
    #[no_mangle]
    pub extern "C" fn wrote(at: u32, len: u32) -> u32 { done(T.with_borrow_mut(|t| t.wrote(at, len)).unwrap_or_default()) }
    #[no_mangle]
    pub extern "C" fn placed() -> *const u32 { T.with_borrow(|t| t.placed.as_ptr()) }
    #[no_mangle]
    pub extern "C" fn places() -> u32 { T.with_borrow(|t| t.placed.len() as u32) }
    #[no_mangle]
    pub extern "C" fn learn(at: u32, slot: u32, made: u32) { T.with_borrow_mut(|t| t.learn(at, slot, made != 0)) }
    #[no_mangle]
    pub extern "C" fn want(at: u32) { T.with_borrow_mut(|t| t.want(at)) }
    #[no_mangle]
    pub extern "C" fn forget(high: u32) { T.with_borrow_mut(|t| t.forget(high)) }
    #[no_mangle]
    pub extern "C" fn pack() -> u32 {
        let mut p = Program::new();
        done(T.with_borrow_mut(|t| t.pack(&mut p)))
    }
    #[no_mangle]
    pub extern "C" fn guard(how: u32) { T.with_borrow_mut(|t| t.guard = match how { 1 => Guard::Made, 2 => Guard::Nulls, _ => Guard::All }) }
    #[no_mangle]
    pub extern "C" fn names() { T.with_borrow_mut(|t| t.names = true) }
    /// For checking: whether a function is there, and whether a byte is of its instructions.
    #[no_mangle]
    pub extern "C" fn is(at: u32) -> u32 { T.with_borrow(|t| t.own.contains_key(&at) as u32) }
    #[no_mangle]
    pub extern "C" fn covers(at: u32, byte: u32) -> u32 { T.with_borrow(|t| t.own[&at].iter().any(|&(a, b)| a <= byte && byte < b) as u32) }
    #[no_mangle]
    pub extern "C" fn out() -> *const u8 { OUT.with_borrow(|o| o.as_ptr()) }
    /// Its place in the table, times two, and one if it is there.
    #[no_mangle]
    pub extern "C" fn place(at: u32) -> u32 { let (s, made) = T.with_borrow_mut(|t| t.place(at)); s * 2 + made as u32 }
    /// Tells `known` of every function that has a place.
    #[no_mangle]
    pub extern "C" fn list() { T.with_borrow(|t| for (at, s) in &t.slots { unsafe { known(*at, s.0, (s.1 == Is::Made) as u32) } }) }
    #[no_mangle]
    pub extern "C" fn size() -> u32 { T.with_borrow(|t| t.size()) }
    #[no_mangle]
    pub extern "C" fn count(k: u32) -> u32 { T.with_borrow(|t| t.counts[k as usize]) }
}
