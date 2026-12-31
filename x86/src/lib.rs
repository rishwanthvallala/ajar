//! x86-64 machine code to WebAssembly modules. docs/dev/x86.md says why and how.

mod emit;
mod func;
mod region;
mod wasm;

use emit::{FIRST, MULHS};
pub use region::Bytes;
use std::collections::HashMap;
use wasm::*;

#[derive(Clone, Copy, PartialEq)]
enum Is { Named, Asked, Made }

/// What has been translated of one program, and where each function is in its table.
#[derive(Default)]
pub struct Translator {
    slots: HashMap<u32, (u32, Is)>,
    next: u32,
    /// Instructions read, functions made and bytes written.
    pub counts: [u32; 3],
}

struct Naming<'a> {
    t: &'a mut Translator,
    here: &'a HashMap<u32, u32>,
    new: &'a mut Vec<(u32, u32)>,
}

impl func::Names for Naming<'_> {
    fn slot(&mut self, at: u32) -> u32 {
        let (slot, is) = self.t.slot(at);
        if is == Is::Named { self.t.slots.insert(at, (slot, Is::Asked)); self.new.push((at, slot)) }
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
    pub fn module(&mut self, mem: &mut dyn Bytes, entry: u32, more: usize) -> Vec<u8> {
        let mut regions = vec![region::find(mem, entry)];
        let mut here = HashMap::from([(entry, FIRST)]);
        let mut k = 0;
        while k < regions.len() {
            let calls: Vec<u32> = regions[k].blocks.iter().filter_map(|b| match b.end { region::End::Call { to, .. } => Some(to), _ => None }).collect();
            for to in calls {
                if regions.len() > more || here.contains_key(&to) || self.slot(to).1 == Is::Made { continue }
                here.insert(to, FIRST + regions.len() as u32);
                regions.push(region::find(mem, to));
            }
            k += 1;
        }
        let mut new = Vec::new();
        let mut code: Vec<Vec<u8>> = vec![high_unsigned(), high_signed()];
        let mut places: Vec<(u32, u32)> = Vec::new();
        for r in &regions {
            let f = func::translate(mem, r, &mut Naming { t: self, here: &here, new: &mut new });
            code.push(f.body);
            self.counts[0] += r.instructions as u32;
        }
        self.counts[1] += regions.len() as u32;
        for (n, r) in regions.iter().enumerate() {
            let slot = self.slot(r.entry).0;
            self.slots.insert(r.entry, (slot, Is::Made));
            places.push((slot, FIRST + n as u32));
        }
        // What is named and not here yet: made when it is first called
        for (at, slot) in new {
            if self.slot(at).1 == Is::Made { continue }
            places.push((slot, FIRST + (code.len() - 2) as u32));
            let mut c = Code::default();
            c.i32(at as i32).opn(0x10, emit::MISS).get(0).i32(slot as i32).op(0x13).op(0).op(0).end();
            let mut body = vec![0];
            body.extend(c.0);
            code.push(body);
        }
        let m = write(&code, &places);
        self.counts[2] += m.len() as u32;
        m
    }
}

fn write(code: &[Vec<u8>], places: &[(u32, u32)]) -> Vec<u8> {
    let mut m = b"\0asm\x01\0\0\0".to_vec();
    let types: [(&[u8], &[u8]); 5] = [(&[I32], &[I32]), (&[I32, I32], &[I32]), (&[I32, I32, I32, I32], &[I32]), (&[I64, I64], &[I64]), (&[I32], &[])];
    let mut s = vec![types.len() as u8];
    for (p, r) in types { s.push(0x60); s.push(p.len() as u8); s.extend(p); s.push(r.len() as u8); s.extend(r) }
    section(&mut m, 1, &s);
    let mut s = vec![7u8];
    for (n, k) in [("miss", 4u8), ("find", 1), ("syscall", 1), ("stop", 1), ("help", 2)] { name(&mut s, "e"); name(&mut s, n); s.extend([0, k]) }
    name(&mut s, "e"); name(&mut s, "m"); s.extend([2, 3, 0]); uleb(&mut s, 65536);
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
    extern "C" { fn fetch(at: u32, to: *mut u8, len: u32) -> u32; }

    /// The program's memory, a page at a time.
    struct Program { page: u32, have: usize, bytes: Box<[u8; 4096]> }
    impl Program {
        fn turn(&mut self, page: u32) { if self.page != page { self.have = unsafe { fetch(page << 12, self.bytes.as_mut_ptr(), 4096) } as usize; self.page = page } }
    }
    impl Bytes for Program {
        fn read(&mut self, at: u32, out: &mut [u8]) -> usize {
            for (n, b) in out.iter_mut().enumerate() {
                let a = at.wrapping_add(n as u32);
                self.turn(a >> 12);
                let k = a as usize & 4095;
                if k >= self.have { return n }
                *b = self.bytes[k];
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
    pub extern "C" fn translate(at: u32, more: u32) -> u32 {
        let mut p = Program { page: u32::MAX, have: 0, bytes: Box::new([0; 4096]) };
        let m = T.with_borrow_mut(|t| t.module(&mut p, at, more as usize));
        let n = m.len() as u32;
        OUT.set(m);
        n
    }
    #[no_mangle]
    pub extern "C" fn out() -> *const u8 { OUT.with_borrow(|o| o.as_ptr()) }
    /// Its place in the table, times two, and one if it is there.
    #[no_mangle]
    pub extern "C" fn place(at: u32) -> u32 { let (s, made) = T.with_borrow_mut(|t| t.place(at)); s * 2 + made as u32 }
    #[no_mangle]
    pub extern "C" fn size() -> u32 { T.with_borrow(|t| t.size()) }
    #[no_mangle]
    pub extern "C" fn count(k: u32) -> u32 { T.with_borrow(|t| t.counts[k as usize]) }
}
