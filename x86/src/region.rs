//! One function's code, found by following its jumps, as blocks.

use iced_x86::{Decoder, DecoderOptions, FlowControl, Instruction, Mnemonic, OpKind, Register};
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
    JumpAt,
    /// A jump table: the register that is its index, and a block for each entry.
    Table { index: Register, at: usize, to: Vec<usize> },
    Syscall { back: usize, next: u64 },
    Return,
    /// On elsewhere: this function is too long, when the flags go too, or it ends in a `jmp` to another.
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
    pub blocks: Vec<Block>,
    pub instructions: usize,
}

const MOST: usize = 5000;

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

/// `jmp [table + reg*8]`, or gcc's and clang's `lea b,[table]; movsxd r,[b+i*4]; add r,b; jmp r`,
/// after a compare that says how many there are. The index register, where in the
/// block it is read, and the addresses.
fn table(mem: &mut dyn Bytes, before: &[Instruction], jmp: &Instruction, above: &[&Vec<Instruction>]) -> Option<(Register, usize, Vec<u32>)> {
    let (index, at, base, wide) = if jmp.op0_kind() == OpKind::Memory {
        if jmp.memory_index() == Register::None || jmp.memory_index_scale() != 8 || jmp.memory_base() != Register::None {
            return None;
        }
        (jmp.memory_index(), before.len(), jmp.memory_displacement64(), true)
    } else {
        let to = jmp.op0_register().full_register();
        let add = before.iter().rposition(|i| i.mnemonic() == Mnemonic::Add && i.op0_kind() == OpKind::Register && i.op1_kind() == OpKind::Register && i.op0_register() == to)?;
        let one = before[add].op1_register();
        // Either of the two may be the table
        let load = before[..add].iter().rposition(|i| i.mnemonic() == Mnemonic::Movsxd && i.op1_kind() == OpKind::Memory && i.memory_index_scale() == 4 && (i.op0_register() == to || i.op0_register() == one))?;
        let l = &before[load];
        let b = l.memory_base();
        let lea = |code: &[Instruction]| code.iter().rev().find(|i| i.mnemonic() == Mnemonic::Lea && i.op0_register() == b).filter(|i| i.is_ip_rel_memory_operand()).map(|i| i.ip_rel_memory_address());
        let base = lea(&before[..load]).or_else(|| above.iter().find_map(|c| lea(c)))?;
        (l.memory_index(), load, base.wrapping_add(if l.is_ip_rel_memory_operand() { 0 } else { l.memory_displacement64() }), false)
    };
    if index == Register::None {
        return None;
    }
    // The nearest compare of that register with a number
    let same = |r: Register| r.is_gpr() && r.full_register() == index.full_register();
    let bound = |code: &[Instruction]| {
        code.iter().rev().find_map(|i| {
            let k = (1..i.op_count()).find(|&k| !matches!(i.op_kind(k), OpKind::Register | OpKind::Memory | OpKind::NearBranch64))?;
            match i.mnemonic() {
                Mnemonic::Cmp if i.op0_kind() == OpKind::Register && same(i.op0_register()) => Some(i.immediate(k) + 1),
                Mnemonic::And if i.op0_kind() == OpKind::Register && same(i.op0_register()) => Some(i.immediate(k) + 1),
                _ => None,
            }
        })
    };
    let most = bound(&before[..at.min(before.len())]).or_else(|| above.iter().find_map(|c| bound(c))).filter(|&n| n <= 2048)?;
    let mut to = Vec::new();
    for k in 0..most {
        let target = if wide {
            let mut b = [0u8; 8];
            if mem.read((base + k * 8) as u32, &mut b) < 8 { break }
            u64::from_le_bytes(b)
        } else {
            let mut b = [0u8; 4];
            if mem.read((base + k * 4) as u32, &mut b) < 4 { break }
            base.wrapping_add(i32::from_le_bytes(b) as i64 as u64)
        };
        to.push(target as u32);
    }
    (to.len() as u64 == most).then_some((index, at, to))
}

pub fn find(mem: &mut dyn Bytes, entry: u32) -> Region {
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
            if code.len() >= MOST { too_long = true; break }
            let Some(i) = decode(mem, at) else { break };
            code.insert(at, i);
            here.push(i);
            let next = i.next_ip32();
            let mut go = |to: u32, todo: &mut Vec<u32>, from: &mut HashMap<u32, u32>| {
                if heads.insert(to) { todo.push(to) }
                from.entry(to).or_insert(head);
            };
            match i.flow_control() {
                // A call too, to whoever decodes it
                _ if i.mnemonic() == Mnemonic::Syscall => go(next, &mut todo, &mut from),
                FlowControl::Next => { at = next; continue }
                FlowControl::ConditionalBranch => { go(next, &mut todo, &mut from); go(i.near_branch_target() as u32, &mut todo, &mut from) }
                FlowControl::UnconditionalBranch => {
                    let to = i.near_branch_target() as u32;
                    // Far off, it is another function's beginning
                    if (to as i64 - entry as i64).abs() < 1 << 16 { go(to, &mut todo, &mut from) }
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
    let _ = too_long;
    // The heads that have code, the entry first
    let mut order: Vec<u32> = vec![entry];
    order.extend(heads.iter().copied().filter(|h| *h != entry && code.contains_key(h)));
    let number: HashMap<u32, usize> = order.iter().enumerate().map(|(n, a)| (*a, n)).collect();
    let mut blocks: Vec<Block> = Vec::new();
    let mut leaves: Vec<(usize, u8, u32)> = Vec::new(); // a way out of the region, to be made a block
    for (n, &head) in order.iter().enumerate() {
        let (mut at, mut list) = (head, Vec::new());
        let end = loop {
            let Some(&i) = code.get(&at) else { break if list.is_empty() || too_long { End::Leave(at, true) } else { End::Stop(at) } };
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
                FlowControl::UnconditionalBranch => { let t = i.near_branch_target() as u32; break match number.get(&t) { Some(&b) => End::Jump(b), None => End::Leave(t, false) } }
                FlowControl::Call => { let back = to(0, next); break End::Call { to: i.near_branch_target() as u32, back, ret: next as u64 } }
                FlowControl::IndirectCall => { list.push(i); let back = to(0, next); break End::CallAt { back, ret: next as u64 } }
                FlowControl::IndirectBranch => {
                    if let Some((index, k, targets)) = tables.get(&at) {
                        if let Some(at) = list.iter().position(|x: &Instruction| x.ip32() == *k).or((*k == i.ip32()).then_some(list.len())) {
                            if targets.iter().all(|t| number.contains_key(t)) {
                                let to = targets.iter().map(|t| number[t]).collect();
                                break End::Table { index: *index, at, to };
                            }
                        }
                    }
                    list.push(i);
                    break End::JumpAt;
                }
                FlowControl::Return => { list.push(i); break End::Return }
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
    Region { entry, blocks, instructions: code.len() }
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
