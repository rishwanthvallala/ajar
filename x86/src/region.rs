//! One function's code, found by following its jumps, as blocks.

use iced_x86::{ConditionCode, Decoder, DecoderOptions, FlowControl, Instruction, Mnemonic, OpKind, Register};
use crate::emit::flag_bits;
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// Where the program's bytes come from.
pub trait Bytes {
    /// Up to `out.len()` bytes at `at`; how many there were.
    fn read(&mut self, at: u32, out: &mut [u8]) -> usize;
}

/// How a block ends. Numbers are blocks, addresses are `u32`.
#[derive(Clone, Debug)]
pub enum End {
    Jump(usize),
    /// If so the first, or else the second.
    If(usize, usize),
    Call { to: u32, back: usize, ret: u64 },
    CallAt { back: usize, ret: u64 },
    /// Whether the flags may be asked for where it goes: compilers do, past a table of their own.
    JumpAt(bool),
    /// A jump table: the register that is its index, and a block for each entry.
    Table { index: Register, at: usize, to: Vec<usize> },
    Syscall { back: usize, next: u64 },
    /// Whether whoever called it asks for the flags: no compiler does, but by hand it is done.
    Return(bool),
    /// On elsewhere: this function is too long, when the flags go too, or it ends in a `jmp` to another.
    /// To a place of its own that was cut off the flags go too: a compiler may put a `jmp` between a
    /// comparison and who asks for it. Go's does.
    Leave(u32, bool),
    /// What cannot be run.
    Stop(u32),
}

#[derive(Clone, Debug)]
pub struct Block {
    pub at: u32,
    pub code: Vec<Instruction>,
    pub end: End,
}

pub struct Region {
    pub entry: u32,
    /// Where its instructions are: from, to.
    pub spans: Vec<(u32, u32)>,
    pub blocks: Vec<Block>,
    pub instructions: usize,
}

/// Instructions in one, at most: of a whole function, and where that is not known.
pub const MOST: usize = 12000;
pub const MOST_UNBOUND: usize = 5000;

impl Region {
    /// The functions whose flags are asked for here, when they are back.
    pub fn asks(&self) -> impl Iterator<Item = u32> + '_ {
        self.blocks.iter().filter_map(|b| match b.end {
            End::Call { to, back, .. } => self.blocks[back].code.iter().find(|i| flag_bits(i.rflags_read() | i.rflags_modified()) != 0).filter(|i| flag_bits(i.rflags_read()) != 0).map(|_| to),
            _ => None,
        })
    }
    /// The flags go back with it, and on to where it goes instead: those are given.
    pub fn keep(&mut self) -> Vec<u32> {
        let mut on = Vec::new();
        for b in &mut self.blocks { match &mut b.end { End::Return(f) => *f = true, End::Leave(to, f) => { *f = true; on.push(*to) } _ => {} } }
        on
    }
}

impl End {
    pub fn next(&self) -> Vec<usize> {
        match self {
            End::Jump(a) => vec![*a],
            End::If(a, b) => vec![*a, *b],
            End::Call { back, .. } | End::CallAt { back, .. } | End::Syscall { back, .. } => vec![*back],
            End::Table { to, .. } => to.clone(),
            _ => vec![],
        }
    }
}

fn decode(mem: &mut dyn Bytes, at: u32) -> Option<Instruction> {
    let mut buf = [0u8; 15];
    let n = mem.read(at, &mut buf);
    let mut d = Decoder::with_ip(64, &buf[..n], at as u64, DecoderOptions::NONE);
    let i = d.decode();
    (!i.is_invalid()).then_some(i)
}

/// The code before a jump, the nearest first, as far as it is known.
fn back<'a>(before: &'a [Instruction], above: &'a [&'a Vec<Instruction>]) -> impl Iterator<Item = &'a Instruction> {
    before.iter().rev().chain(above.iter().flat_map(|c| c.iter().rev()))
}
fn writes(i: &Instruction, r: Register) -> bool {
    i.op_count() > 0 && i.op0_kind() == OpKind::Register && i.op0_register().full_register() == r && !matches!(i.mnemonic(), Mnemonic::Cmp | Mnemonic::Test | Mnemonic::Push | Mnemonic::Bt)
}
/// What `lea` put in a register: an address of the program's own.
fn address(before: &[Instruction], above: &[&Vec<Instruction>], r: Register) -> Option<u64> {
    back(before, above).find(|i| writes(i, r)).filter(|i| i.mnemonic() == Mnemonic::Lea && i.is_ip_rel_memory_operand()).map(|i| i.ip_rel_memory_address())
}
/// How many values a register can have, by the compare or the `and` that came last.
fn bound(before: &[Instruction], above: &[&Vec<Instruction>], r: Register) -> Option<u64> {
    let mut r = r.full_register();
    let mut then = None;
    for i in back(before, above) {
        if i.flow_control() == FlowControl::ConditionalBranch { then = Some(i.condition_code()); continue }
        let first = i.op_count() == 2 && i.op0_kind() == OpKind::Register && i.op0_register().full_register() == r;
        let number = i.op_count() == 2 && !matches!(i.op1_kind(), OpKind::Register | OpKind::Memory);
        if first && number && i.mnemonic() == Mnemonic::Cmp && then.is_some() {
            return match then? { ConditionCode::a | ConditionCode::be => Some(i.immediate(1) + 1), ConditionCode::ae | ConditionCode::b => Some(i.immediate(1)), _ => None };
        }
        if first && number && i.mnemonic() == Mnemonic::And { return Some(i.immediate(1) + 1) }
        if !writes(i, r) { continue }
        // The same number, from another register
        if !matches!(i.mnemonic(), Mnemonic::Mov | Mnemonic::Movzx | Mnemonic::Movsxd) || i.op1_kind() != OpKind::Register || !i.op1_register().is_gpr() { return None }
        r = i.op1_register().full_register();
    }
    None
}
/// `jmp [table + reg*8]`, or gcc's and clang's `lea b,[table]; movsxd r,[b+i*4]; add r,b; jmp r`,
/// after a compare that says how many there are. The index register, where in the
/// block it is read, and the addresses. Beyond those, the jump goes by its address.
fn table(mem: &mut dyn Bytes, before: &[Instruction], jmp: &Instruction, above: &[&Vec<Instruction>]) -> Option<(Register, usize, Vec<u32>)> {
    let (index, at, from, plus, wide) = if jmp.op0_kind() == OpKind::Memory {
        if jmp.memory_index() == Register::None || jmp.memory_index_scale() != 8 || jmp.memory_base() != Register::None {
            return None;
        }
        (jmp.memory_index(), before.len(), jmp.memory_displacement64(), 0, true)
    } else {
        let to = jmp.op0_register().full_register();
        let add = before.iter().rposition(|i| writes(i, to))?;
        let a = &before[add];
        if a.mnemonic() != Mnemonic::Add || a.op1_kind() != OpKind::Register { return None }
        let one = a.op1_register();
        // Either of the two is the entry, and the other what it counts from
        let is = |r: Register| before[..add].iter().rposition(|i| writes(i, r)).filter(|&n| before[n].mnemonic() == Mnemonic::Movsxd && before[n].op1_kind() == OpKind::Memory && before[n].memory_index_scale() == 4);
        let (load, other) = is(to).map(|n| (n, one)).or_else(|| is(one).map(|n| (n, to)))?;
        let l = &before[load];
        let from = address(&before[..load], above, l.memory_base())?.wrapping_add(l.memory_displacement64());
        (l.memory_index(), load, from, address(&before[..add], above, other)?, false)
    };
    if index == Register::None { return None }
    let most = bound(&before[..at], above, index).filter(|&n| n <= 2048)?;
    let mut to = Vec::new();
    for k in 0..most {
        let mut b = [0u8; 8];
        let n = if wide { 8 } else { 4 };
        if mem.read((from + k * n as u64) as u32, &mut b[..n]) < n { return None }
        to.push(if wide { u64::from_le_bytes(b) } else { plus.wrapping_add(i32::from_le_bytes(b[..4].try_into().unwrap()) as i64 as u64) } as u32);
    }
    (!to.is_empty()).then_some((index, at, to))
}

/// Where the host lists the files that code is from, as shared.mjs says: how many, then of each
/// [from, to, its `.eh_frame_hdr`].
const TABLES: u32 = 0x3f0000;
fn word(mem: &mut dyn Bytes, at: u32) -> Option<u32> { let mut b = [0; 4]; (mem.read(at, &mut b) == 4).then(|| u32::from_le_bytes(b)) }

/// A Go program's own table, of Go 1.20 and later: where each of its functions begins, and there the one before ends.
fn go(mem: &mut dyn Bytes, head: u32, at: u32) -> Option<(u32, u32)> {
    if word(mem, head)? != 0xfffffff1 { return None }
    let (n, text, list) = (word(mem, head + 8)?, word(mem, head + 24)?, head.wrapping_add(word(mem, head + 64)?));
    let x = at.checked_sub(text)?;
    let (mut a, mut b) = (0, n);
    while a < b {
        let m = (a + b) / 2;
        if word(mem, list + m * 8)? <= x { a = m + 1 } else { b = m }
    }
    let e = list + a.checked_sub(1)? * 8;
    // After the last is where the text ends
    let (from, to) = (text + word(mem, e)?, text + word(mem, e + 8)?);
    (text != 0 && at < to).then_some((from, to))
}

/// The function that `at` is in, from and to, by the table its file has for unwinding the stack.
/// The part of a function that is hardly ever run is elsewhere, with bounds of its own.
pub fn bounds(mem: &mut dyn Bytes, at: u32) -> Option<(u32, u32)> {
    let n = word(mem, TABLES)?;
    let head = (0..n).find_map(|k| {
        let e = TABLES + 4 + k * 12;
        (word(mem, e)? <= at && at < word(mem, e + 4)?).then(|| word(mem, e + 8)).flatten()
    })?;
    if head & 1 != 0 { return go(mem, head & !1, at) }
    // Sorted, each number from where the table begins: the only kind linkers write
    if word(mem, head)? != 0x3b031b01 { return None }
    let (mut a, mut b) = (0, word(mem, head + 8)?);
    while a < b {
        let m = (a + b) / 2;
        if head.wrapping_add(word(mem, head + 12 + m * 8)?) <= at { a = m + 1 } else { b = m }
    }
    let e = head + 12 + a.checked_sub(1)? * 8;
    let (from, fde) = (head.wrapping_add(word(mem, e)?), head.wrapping_add(word(mem, e + 4)?));
    if (fde + 8).wrapping_add(word(mem, fde + 8)?) != from { return None }
    let to = from.checked_add(word(mem, fde + 12)?)?;
    (at < to).then_some((from, to))
}

pub fn find(mem: &mut dyn Bytes, entry: u32, most: usize) -> Region {
    // What is not in these is another function, whatever leads there: after a call that never
    // comes back, the next one begins. Without them it is as far as it goes.
    let mut parts: Vec<(u32, u32)> = bounds(mem, entry).into_iter().collect();
    let bound = !parts.is_empty();
    let within = |parts: &[(u32, u32)], a: u32| !bound || parts.iter().any(|p| p.0 <= a && a < p.1);
    let mut code: HashMap<u32, Instruction> = HashMap::new();
    let mut heads: BTreeSet<u32> = BTreeSet::from([entry]);
    let mut tables: BTreeMap<u32, (Register, u32, Vec<u32>)> = BTreeMap::new();
    let mut from: HashMap<u32, u32> = HashMap::new(); // a block, and one that goes to it
    let mut todo = vec![entry];
    let mut too_long = false;
    while let Some(head) = todo.pop() {
        let (mut at, mut here) = (head, Vec::new());
        loop {
            if code.contains_key(&at) { break }
            if code.len() >= most { too_long = true; break }
            if !within(&parts, at) { break }
            let Some(i) = decode(mem, at) else { break };
            code.insert(at, i);
            here.push(i);
            let next = i.next_ip32();
            let mut go = |to: u32, todo: &mut Vec<u32>, from: &mut HashMap<u32, u32>| {
                if heads.insert(to) { todo.push(to) }
                from.entry(to).or_insert(head);
            };
            // Somewhere else on a condition: most likely its own, for what is hardly ever so
            let also = |to: u32, parts: &mut Vec<(u32, u32)>, mem: &mut dyn Bytes| if !within(parts, to) { parts.extend(bounds(mem, to)) };
            match i.flow_control() {
                // A call too, to whoever decodes it
                _ if i.mnemonic() == Mnemonic::Syscall => go(next, &mut todo, &mut from),
                FlowControl::Next => { at = next; continue }
                FlowControl::ConditionalBranch => { also(i.near_branch_target() as u32, &mut parts, mem); go(next, &mut todo, &mut from); go(i.near_branch_target() as u32, &mut todo, &mut from) }
                FlowControl::UnconditionalBranch => {
                    let to = i.near_branch_target() as u32;
                    // Far off, it is another function's beginning
                    if if bound { within(&parts, to) } else { (to as i64 - entry as i64).abs() < 1 << 16 } { go(to, &mut todo, &mut from) }
                }
                FlowControl::Call | FlowControl::IndirectCall => go(next, &mut todo, &mut from),
                FlowControl::IndirectBranch => {
                    let mut above = Vec::new();
                    let mut b = head;
                    for _ in 0..4 {
                        let Some(&f) = from.get(&b) else { break };
                        let mut list = Vec::new();
                        let mut a = f;
                        while let Some(i) = code.get(&a) {
                            list.push(*i);
                            if i.flow_control() != FlowControl::Next { break }
                            a = i.next_ip32();
                        }
                        above.push(list);
                        b = f;
                    }
                    let above: Vec<&Vec<Instruction>> = above.iter().collect();
                    let n = here.len() - 1;
                    if let Some((index, k, to)) = table(mem, &here[..n], &i, &above) {
                        for &t in &to { go(t, &mut todo, &mut from) }
                        tables.insert(at, (index, here[k].ip32(), to));
                    }
                }
                _ => {}
            }
            break;
        }
    }
    // The heads that have code, the entry first
    let mut order: Vec<u32> = vec![entry];
    order.extend(heads.iter().copied().filter(|h| *h != entry && code.contains_key(h)));
    let number: HashMap<u32, usize> = order.iter().enumerate().map(|(n, a)| (*a, n)).collect();
    let mut blocks: Vec<Block> = Vec::new();
    let mut leaves: Vec<(usize, u8, u32)> = Vec::new(); // a way out of the region, to be made a block
    for (n, &head) in order.iter().enumerate() {
        let (mut at, mut list) = (head, Vec::new());
        let end = loop {
            let Some(&i) = code.get(&at) else { break if list.is_empty() || too_long || !within(&parts, at) { End::Leave(at, true) } else { End::Stop(at) } };
            let next = i.next_ip32();
            let mut to = |which: u8, a: u32| number.get(&a).copied().unwrap_or_else(|| { leaves.push((n, which, a)); usize::MAX });
            match i.flow_control() {
                _ if i.mnemonic() == Mnemonic::Syscall => { let back = to(0, next); break End::Syscall { back, next: next as u64 } }
                FlowControl::Next => {
                    list.push(i);
                    at = next;
                    if let Some(&b) = number.get(&at) { break End::Jump(b) }
                    continue;
                }
                FlowControl::ConditionalBranch => { list.push(i); let t = i.near_branch_target() as u32; let a = to(0, t); let b = to(1, next); break End::If(a, b) }
                FlowControl::UnconditionalBranch => { let t = i.near_branch_target() as u32; break match number.get(&t) { Some(&b) => End::Jump(b), None => End::Leave(t, if bound { within(&parts, t) } else { too_long }) } }
                FlowControl::Call => { let back = to(0, next); break End::Call { to: i.near_branch_target() as u32, back, ret: next as u64 } }
                FlowControl::IndirectCall => { list.push(i); let back = to(0, next); break End::CallAt { back, ret: next as u64 } }
                FlowControl::IndirectBranch => {
                    if let Some((index, k, targets)) = tables.get(&at) {
                        if let Some(at) = list.iter().position(|x: &Instruction| x.ip32() == *k).or((*k == i.ip32()).then_some(list.len())) {
                            if targets.iter().all(|t| number.contains_key(t)) {
                                let to = targets.iter().map(|t| number[t]).collect();
                                list.push(i);
                                break End::Table { index: *index, at, to };
                            }
                        }
                    }
                    // A switch: its places may ask for what was compared before it. Go's do, and its tables have a
                    // base. Nothing that is called by address is found by an index
                    let switch = |i: &Instruction| i.memory_index() != Register::None;
                    let flags = tables.contains_key(&at) || if i.op0_kind() == OpKind::Memory { switch(&i) } else { list.iter().rev().find(|x| writes(x, i.op0_register().full_register())).is_some_and(|x| x.op_count() > 1 && x.op1_kind() == OpKind::Memory && switch(x)) };
                    list.push(i);
                    break End::JumpAt(flags);
                }
                FlowControl::Return => { list.push(i); break End::Return(false) }
                _ => break End::Stop(at),
            }
        };
        blocks.push(Block { at: head, code: list, end });
    }
    for (n, which, a) in leaves {
        let b = blocks.len();
        blocks.push(Block { at: a, code: vec![], end: End::Leave(a, true) });
        match (&mut blocks[n].end, which) {
            (End::If(t, _), 0) | (End::If(_, t), 1) => *t = b,
            (End::Call { back, .. } | End::CallAt { back, .. } | End::Syscall { back, .. }, _) => *back = b,
            _ => unreachable!(),
        }
    }
    let mut spans: Vec<(u32, u32)> = code.values().map(|i| (i.ip32(), i.next_ip32())).collect();
    spans.sort_unstable();
    spans.dedup_by(|b, a| { let on = b.0 <= a.1; if on { a.1 = a.1.max(b.1) } on });
    Region { entry, spans, blocks, instructions: code.len() }
}

/// The order the blocks are written in, and who is over whom.
pub struct Shape {
    /// Blocks that can be reached, each before those it alone leads to.
    pub order: Vec<usize>,
    pub place: Vec<usize>,
    /// The blocks right under each in the dominator tree, in that order.
    pub under: Vec<Vec<usize>>,
    /// Come to from more than one place, or by a table: it needs a label.
    pub joined: Vec<bool>,
    pub looped: Vec<bool>,
    /// A loop with two ways in, which cannot be nested blocks.
    pub tangled: bool,
}

pub fn shape(blocks: &[Block]) -> Shape {
    let n = blocks.len();
    let next: Vec<Vec<usize>> = blocks.iter().map(|b| b.end.next()).collect();
    // Reverse postorder
    let (mut seen, mut post, mut stack) = (vec![false; n], Vec::new(), vec![(0usize, 0usize)]);
    seen[0] = true;
    while let Some((b, k)) = stack.last_mut() {
        if let Some(&t) = next[*b].get(*k) {
            *k += 1;
            if !seen[t] { seen[t] = true; stack.push((t, 0)) }
        } else {
            post.push(*b);
            stack.pop();
        }
    }
    let order: Vec<usize> = post.into_iter().rev().collect();
    let mut place = vec![usize::MAX; n];
    for (p, &b) in order.iter().enumerate() { place[b] = p }
    let mut before: Vec<Vec<usize>> = vec![vec![]; n];
    for &b in &order { for &t in &next[b] { before[t].push(b) } }
    // Dominators: Cooper, Harvey and Kennedy's
    let mut over = vec![usize::MAX; n];
    over[0] = 0;
    loop {
        let mut changed = false;
        for &b in &order[1..] {
            let mut new = usize::MAX;
            for &p in &before[b] {
                if over[p] == usize::MAX { continue }
                if new == usize::MAX { new = p; continue }
                let (mut x, mut y) = (p, new);
                while x != y {
                    while place[x] > place[y] { x = over[x] }
                    while place[y] > place[x] { y = over[y] }
                }
                new = x;
            }
            if over[b] != new { over[b] = new; changed = true }
        }
        if !changed { break }
    }
    let (mut joined, mut looped, mut tangled) = (vec![false; n], vec![false; n], false);
    for &b in &order {
        let ahead = before[b].iter().filter(|&&p| place[p] < place[b]).count();
        joined[b] = ahead > 1 || before[b].iter().any(|&p| matches!(blocks[p].end, End::Table { .. }));
        for &p in before[b].iter().filter(|&&p| place[p] >= place[b]) {
            looped[b] = true;
            let mut x = p;
            while place[x] > place[b] { x = over[x] }
            if x != b { tangled = true }
        }
    }
    let mut under = vec![vec![]; n];
    for &b in &order[1..] { under[over[b]].push(b) }
    Shape { order, place, under, joined, looped, tangled }
}
