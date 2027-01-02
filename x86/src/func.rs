//! A function: its blocks' code, in the nesting WebAssembly wants, with the
//! registers brought in and put away around it.

use crate::emit::{Guard, flag_bits, state, Body, Emit, FIND, FLAGS, LEFT, S, STOP, SYSCALL};
use crate::region::{self, Block, Bytes, End, Region, Shape};
use crate::wasm::*;
use iced_x86::Mnemonic;

pub struct Func {
    pub body: Vec<u8>,
}

/// How a function names another: in this module, or by its place in the table.
pub trait Names {
    fn slot(&mut self, at: u32) -> u32;
    fn here(&self, at: u32) -> Option<u32>;
}

/// A loop goes round this often before it is begun again, as a function newly
/// called: V8 does not move a loop that is running to its better code. And a
/// signal is seen to there.
const TURNS: i32 = 1 << 16;

enum Around { If, Loop(usize), Block(usize) }

/// See `rest`.
enum Do { Tree(usize), Then(usize), Go(usize, usize), Else, EndIf, LoopEnd }
struct Whole<'a, 'b> {
    takes: i32,
    todo: Vec<Do>,
    e: Emit<'a>,
    after: Vec<u8>,
    names: &'b mut dyn Names,
    blocks: &'b [Block],
    bodies: Vec<Body>,
    shape: Shape,
    wanted: Vec<u64>,
    dirty: Vec<u64>,
    out: Code,
    around: Vec<Around>,
    turns: u32,
    pc: u32,
    stops: u64,
}

/// Which flags are wanted after each instruction, and at each block's end.
fn flags_wanted(blocks: &[Block]) -> (Vec<Vec<u8>>, Vec<u8>) {
    let through = |b: &Block, mut live: u8, each: &mut dyn FnMut(usize, u8)| {
        for (n, i) in b.code.iter().enumerate().rev() {
            each(n, live);
            // By a count in cl, which may be none, they may all stay as they were
            let sometimes = i.op_count() > 1 && i.op_kind(i.op_count() - 1) == iced_x86::OpKind::Register && i.op_register(i.op_count() - 1) == iced_x86::Register::CL
                && matches!(i.mnemonic(), Mnemonic::Shl | Mnemonic::Sal | Mnemonic::Shr | Mnemonic::Sar | Mnemonic::Rol | Mnemonic::Ror | Mnemonic::Shld | Mnemonic::Shrd);
            if !sometimes { live &= !flag_bits(i.rflags_modified()) }
            live |= flag_bits(i.rflags_read());
        }
        live
    };
    let mut start = vec![0u8; blocks.len()];
    let after = |b: &Block, start: &[u8]| match &b.end {
        End::Leave(_, true) | End::JumpAt(true) | End::Return(true) => 0x1f,
        End::Jump(_) | End::If(..) | End::Table { .. } => b.end.next().iter().fold(0, |m, &t| m | start[t]),
        _ => 0,
    };
    loop {
        let mut changed = false;
        for (n, b) in blocks.iter().enumerate().rev() {
            let live = through(b, after(b, &start), &mut |_, _| {});
            if live != start[n] { start[n] = live; changed = true }
        }
        if !changed { break }
    }
    let mut each = Vec::new();
    let mut ends = Vec::new();
    for b in blocks {
        let mut v = vec![0; b.code.len()];
        let end = after(b, &start);
        through(b, end, &mut |n, live| v[n] = live);
        each.push(v);
        ends.push(end);
    }
    (each, ends)
}

pub fn translate(mem: &mut dyn Bytes, jit: bool, guard: Guard, r: &Region, names: &mut dyn Names) -> Func {
    let (need, after) = flags_wanted(&r.blocks);
    let mut e = Emit::new(mem, jit, guard);
    let mut from = vec![vec![]; r.blocks.len()];
    for (n, b) in r.blocks.iter().enumerate() { for t in b.end.next() { from[t].push(n) } }
    let mut bodies: Vec<Body> = Vec::new();
    for (n, b) in r.blocks.iter().enumerate() {
        // Of one that is come to from further down, or back in from a call, nothing is known
        let all = n > 0 && from[n].iter().all(|&f| f < n && !calls(&r.blocks[f].end));
        let looked = if all { from[n].iter().fold(!0, |m, &f| m & bodies[f].looked) } else { 0 };
        bodies.push(e.block(b, &need[n], after[n], looked));
    }
    let blocks: Vec<Block> = r.blocks.iter().zip(&bodies).map(|(b, y)| Block { at: b.at, code: vec![], end: y.end.clone() }).collect();
    let shape = region::shape(&blocks);

    // What may have been changed since it was put away, on the way to each block
    let n = blocks.len();
    let regs = !FLAGS;
    // And what of it is put away when it stops in the middle. Go's handler asks where it was and for its stack, and
    // for the rest of them only to print them when it can't be helped; and it stops at so many places.
    let stops = if guard == Guard::Nulls { 1 << 4 | 1 << 5 } else { regs };
    let mut dirty = vec![0u64; n];
    loop {
        let mut changed = false;
        for &b in &shape.order {
            if calls(&blocks[b].end) { continue }
            let out = (dirty[b] | bodies[b].set) & regs;
            for t in blocks[b].end.next() { if dirty[t] | out != dirty[t] { dirty[t] |= out; changed = true } }
        }
        if !changed { break }
    }
    // What each wants to find in its locals. Putting a register away is a use of it.
    let mut wanted = vec![0u64; n];
    loop {
        let mut changed = false;
        for &b in shape.order.iter().rev() {
            let next = blocks[b].end.next();
            let mut live = 0;
            if !calls(&blocks[b].end) { for &t in &next { live |= wanted[t] } }
            if calls(&blocks[b].end) || next.is_empty() || matches!(blocks[b].end, End::Table { .. }) || next.iter().any(|&t| shape.place[t] <= shape.place[b]) { live |= (dirty[b] | bodies[b].set) & regs }
            if let End::Leave(_, true) | End::JumpAt(true) | End::Return(true) = blocks[b].end { live |= FLAGS }
            if let End::Table { .. } = blocks[b].end { live |= (after[b] as u64) << 32 }
            // Where it may stop on the way, what is put away there has to be there from the beginning
            let new = bodies[b].used | live & !bodies[b].set | if bodies[b].faults { (dirty[b] | bodies[b].set) & stops } else { 0 };
            if new != wanted[b] { wanted[b] = new; changed = true }
        }
        if !changed { break }
    }

    let turns = { e.types.push(I32); e.types.len() as u32 + LEFT };
    let pc = if shape.tangled { e.types.push(I32); e.types.len() as u32 + LEFT } else { 0 };
    // What a call from here takes of it: every local has a place before the host has optimised it
    let takes = 160 + e.types.iter().map(|&t| if t == V128 { 16 } else { 8 }).sum::<i32>();
    let mut w = Whole { takes, e, after, names, blocks: &blocks, bodies, shape, wanted, dirty, out: Code::default(), around: vec![], todo: vec![], turns, pc, stops };
    let faults = w.bodies.iter().any(|b| b.faults);
    if faults { w.out.op(0x02).op(VOID); }
    if w.shape.looped.iter().any(|&l| l) { w.out.i32(TURNS).set(turns); }
    let first = w.wanted[0];
    w.bring(first);
    if w.shape.tangled { w.by_number() } else { w.tree(0) }
    w.rest();
    w.out.op(0x00).end();
    if faults {
        let (at, to) = (w.e.fault, w.e.to);
        w.out.get(S).i32(1).mem(0x36, state::FAULT).get(S).get(at + 1).get(at).i32(4095).op(0x71).op(0x6a).mem(0x36, state::WHERE);
        w.out.get(at).i32(12).op(0x76).get(to).op(0x6a).end();
    }
    let mut body = Vec::new();
    locals(&mut body, &w.e.types);
    body.extend_from_slice(&w.out.0);
    Func { body }
}

fn calls(e: &End) -> bool { matches!(e, End::Call { .. } | End::CallAt { .. } | End::Syscall { .. }) }

impl Whole<'_, '_> {
    fn kinds(mask: u64) -> impl Iterator<Item = (usize, u32)> {
        (0..48).filter(move |b| mask >> b & 1 == 1).map(|b| (b, match b { 0..=15 => b as u32 * 8, 16..=31 => state::XMM + (b as u32 - 16) * 16, 32..=36 => state::FLAGS + (b as u32 - 32) * 4, 40 => state::FS, _ => state::GS }))
    }
    fn bring(&mut self, mask: u64) {
        for (b, off) in Self::kinds(mask) {
            let l = self.e.local(b);
            self.out.get(S);
            match b { 0..=15 => self.out.mem(0x29, off), 16..=31 => self.out.simd_mem(0, off), _ => self.out.mem(0x28, off) }.set(l);
        }
    }
    fn put(&mut self, mask: u64) {
        for (b, off) in Self::kinds(mask & !(3 << 40)) {
            let l = self.e.local(b);
            self.out.get(S).get(l);
            match b { 0..=15 => self.out.mem(0x37, off), 16..=31 => self.out.simd_mem(0x0b, off), _ => self.out.mem(0x36, off) };
        }
    }
    fn changed(&self, b: usize) -> u64 { (self.dirty[b] | self.bodies[b].set) & !FLAGS }
    fn depth(&self, b: usize) -> u32 {
        let back = |a: &Around| matches!(a, Around::Loop(x) | Around::Block(x) if *x == b);
        (self.around.iter().rev().position(back).expect("a label for every block that is jumped to")) as u32
    }

    /// Nested blocks by dominance: Ramsey, "Beyond Relooper", 2022.
    fn tree(&mut self, b: usize) {
        let mut joined: Vec<usize> = self.shape.under[b].iter().copied().filter(|&c| self.shape.joined[c]).collect();
        joined.sort_by_key(|&c| std::cmp::Reverse(self.shape.place[c]));
        if self.shape.looped[b] { self.out.op(0x03).op(VOID); self.around.push(Around::Loop(b)); }
        for &c in &joined { self.out.op(0x02).op(VOID); self.around.push(Around::Block(c)); }
        if self.shape.looped[b] { self.todo.push(Do::LoopEnd); }
        for &c in &joined { self.todo.push(Do::Then(c)); }
        self.fill(b);
    }
    /// What is left to write, last first. A browser's worker has too little stack for a large
    /// function's nesting, so nothing here calls itself: it says what comes after.
    fn rest(&mut self) {
        while let Some(d) = self.todo.pop() {
            match d {
                Do::Tree(b) => self.tree(b),
                Do::Then(b) => { self.out.end(); self.around.pop(); self.tree(b) }
                Do::Go(from, to) => self.go(from, to),
                Do::Else => { self.out.else_(); }
                Do::EndIf => { self.out.end(); self.around.pop(); }
                Do::LoopEnd => { self.out.end(); self.around.pop(); self.out.op(0x00); }
            }
        }
    }
    fn go(&mut self, from: usize, to: usize) {
        if self.shape.tangled {
            if self.shape.place[to] <= self.shape.place[from] { self.turn(from, to) }
            let (pc, d) = (self.pc, self.around.iter().rev().position(|a| matches!(a, Around::Loop(_))).unwrap() as u32);
            self.out.i32(to as i32).set(pc).opn(0x0c, d);
        } else if self.shape.place[to] <= self.shape.place[from] {
            self.turn(from, to);
            let d = self.depth(to);
            self.out.opn(0x0c, d);
        } else if self.shape.joined[to] {
            let d = self.depth(to);
            self.out.opn(0x0c, d);
        } else {
            self.todo.push(Do::Tree(to));
        }
    }
    /// Another time round. After enough of them, on as a call of what begins there.
    fn turn(&mut self, from: usize, to: usize) {
        let t = self.turns;
        self.out.get(t).i32(1).op(0x6b).tee(t).op(0x45).if_(VOID);
        let mask = self.changed(from) | self.wanted[to] & FLAGS;
        self.put(mask);
        let at = self.blocks[to].at;
        self.out.get(S).mem(0x28, state::POKE).if_(VOID).i32(at as i32).op(0x0f).end();
        self.leave(at);
        self.out.end();
    }
    fn leave(&mut self, at: u32) {
        self.out.get(S);
        match self.names.here(at) {
            Some(f) => { self.out.get(LEFT).opn(0x12, f); }
            None => { let s = self.names.slot(at); self.out.get(LEFT).i32(s as i32).op(0x13).op(0).op(0); }
        }
    }
    /// The place in the table of the function at `to`: as last found, or asked for.
    fn find(&mut self) {
        let (to, k) = (self.e.to, self.e.index);
        self.out.get(S).get(to).get(to).i32(11).op(0x76).op(0x73).i32(state::FOUND_MASK).op(0x71).i32(3).op(0x74).op(0x6a).tee(k);
        self.out.mem(0x28, state::FOUND).get(to).op(0x46).if_(I32).get(k).mem(0x28, state::FOUND + 4).else_().get(S).get(to).opn(0x10, FIND).end();
    }
    /// The block's own code, and how it goes on.
    fn fill(&mut self, b: usize) {
        let code = std::mem::take(&mut self.bodies[b].code);
        let end = self.blocks[b].end.clone();
        let all = self.changed(b);
        if self.bodies[b].faults {
            let (to, start, d) = (self.e.to, self.blocks[b].at, self.around.len() as u32 + 1);
            self.out.op(0x02).op(VOID).op(0x02).op(VOID).add(&code).opn(0x0c, 1).end();
            self.put(all & self.stops);
            self.out.i32(start as i32).set(to).opn(0x0c, d).end();
        } else { self.out.add(&code); }
        match end {
            End::Jump(t) => self.go(b, t),
            End::If(t, f) => {
                let c = self.e.cond;
                self.out.get(c);
                let ahead = |w: &Self, t: usize| !w.shape.tangled && w.shape.joined[t] && w.shape.place[t] > w.shape.place[b];
                if ahead(self, t) { let d = self.depth(t); self.out.opn(0x0d, d); self.go(b, f); return }
                if ahead(self, f) { let d = self.depth(f); self.out.op(0x45).opn(0x0d, d); self.go(b, t); return }
                self.out.if_(VOID);
                self.around.push(Around::If);
                self.todo.extend([Do::EndIf, Do::Go(b, f), Do::Else, Do::Go(b, t)]);
            }
            End::Table { to, .. } => {
                let k = self.e.index;
                if self.shape.tangled {
                    // By number: the table picks it in a nest of its own
                    let (pc, d) = (self.pc, self.around.iter().rev().position(|a| matches!(a, Around::Loop(_))).unwrap() as u32);
                    let mut kinds = to.clone();
                    kinds.sort();
                    kinds.dedup();
                    self.out.op(0x02).op(VOID);
                    for _ in &kinds { self.out.op(0x02).op(VOID); }
                    self.out.get(k).op(0x0e);
                    uleb(&mut self.out.0, to.len() as u64);
                    for t in to { uleb(&mut self.out.0, kinds.binary_search(&t).unwrap() as u64) }
                    uleb(&mut self.out.0, kinds.len() as u64);
                    for (n, t) in kinds.iter().enumerate() { self.out.end().i32(*t as i32).set(pc).opn(0x0c, d + (kinds.len() - n) as u32); }
                    self.out.end();
                    self.by_address(all | (self.after[b] as u64) << 32);
                    return;
                }
                let depths: Vec<u32> = to.iter().map(|&t| self.depth(t) + 1).collect();
                self.out.op(0x02).op(VOID).get(k).op(0x0e);
                uleb(&mut self.out.0, depths.len() as u64);
                for d in depths.iter().chain([&0]) { uleb(&mut self.out.0, *d as u64) }
                self.out.end();
                self.by_address(all | (self.after[b] as u64) << 32);
            }
            End::Call { back, ret, .. } | End::CallAt { back, ret } => {
                self.put(all);
                let (to, room) = (self.e.to, self.e.cond);
                // With none left it returns, and so do all who called it, as for any other address:
                // what they had is in memory by now. Whoever called the first goes on there.
                self.out.get(LEFT).i32(self.takes).op(0x6b).tee(room).i32(0).op(0x48).if_(VOID);
                if let End::Call { to: at, .. } = end { self.out.i32(at as i32); } else { self.out.get(to); }
                self.out.op(0x0f).end();
                if let End::Call { to: at, .. } = end {
                    self.out.get(S);
                    match self.names.here(at) {
                        Some(f) => { self.out.get(room).opn(0x10, f); }
                        None => { let s = self.names.slot(at); self.out.get(room).i32(s as i32).op(0x11).op(0).op(0); }
                    }
                } else {
                    self.find();
                    let k = self.e.index;
                    self.out.set(k).get(S).get(room).get(k).op(0x11).op(0).op(0);
                }
                // Back somewhere else is for whoever called this to see to
                self.out.tee(to).i32(ret as i32).op(0x47).if_(VOID).get(to).op(0x0f).end();
                let w = self.wanted[back];
                self.bring(w);
                self.go(b, back);
            }
            End::Syscall { back, next } => {
                self.put(all);
                let to = self.e.to;
                self.out.get(S).i32(next as i32).opn(0x10, SYSCALL).tee(to).if_(VOID).get(to).op(0x0f).end();
                let w = self.wanted[back];
                self.bring(w);
                self.go(b, back);
            }
            End::JumpAt(flags) => self.by_address(all | if flags { FLAGS } else { 0 }),
            End::Return(flags) => { self.put(all | if flags { FLAGS } else { 0 }); let to = self.e.to; self.out.get(to).op(0x0f); }
            End::Leave(at, flags) => { self.put(all | if flags { FLAGS } else { 0 }); self.leave(at) }
            End::Stop(at) => self.stop(all, at),
        }
    }
    fn by_address(&mut self, all: u64) {
        self.put(all);
        self.find();
        let k = self.e.index;
        self.out.set(k).get(S).get(LEFT).get(k).op(0x13).op(0).op(0);
    }
    fn stop(&mut self, all: u64, at: u32) { self.put(all); self.out.get(S).i32(at as i32).opn(0x10, STOP).op(0x0f); }
    /// A tangled one: a loop that goes to the block with the number in `pc`.
    fn by_number(&mut self) {
        let order = self.shape.order.clone();
        self.out.op(0x03).op(VOID);
        self.around.push(Around::Loop(usize::MAX));
        for &b in order.iter().rev() { self.out.op(0x02).op(VOID); self.around.push(Around::Block(b)); }
        let pc = self.pc;
        self.out.get(pc).op(0x0e);
        let n = self.blocks.len();
        uleb(&mut self.out.0, n as u64);
        for b in 0..=n { let k = order.iter().position(|&x| x == b).unwrap_or(0); uleb(&mut self.out.0, k as u64) }
        for &b in &order { self.out.end(); self.around.pop(); self.fill(b); self.rest(); }
        self.out.end();
        self.around.pop();
    }
}
