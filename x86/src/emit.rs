//! What each instruction does, in WebAssembly, one block at a time.
//!
//! A block's code does not know what is around it: it says which registers it
//! wanted (`used`) and which it changed (`set`), and func.rs brings the ones and
//! puts the others away.

use crate::region::{Block, Bytes, End};
use crate::wasm::*;
use iced_x86::{ConditionCode, Instruction, Mnemonic, OpKind, Register, RflagsBits};

/// Where a thread keeps its registers, from the address each function is given.
pub mod state {
    pub const XMM: u32 = 128;
    /// CF, PF, ZF, SF, OF: a number each, 0 or 1.
    pub const FLAGS: u32 = 384;
    pub const DF: u32 = 404;
    pub const FS: u32 = 416;
    pub const GS: u32 = 424;
    pub const MXCSR: u32 = 432;
    /// MMX's eight, apart from the x87's, with which a real one shares them: programs say `emms` between.
    pub const MM: u32 = 448;
    /// Not 0: there is a signal, and it is to go back to the host with its address. See thread.mjs.
    pub const POKE: u32 = 520;
    /// Two flags that are only kept, AC and ID: whether they can be changed says what processor it is.
    pub const ODD: u32 = 528;
    /// Not 0: it is back at the host because what is at that address asked for what is nowhere; and where that was.
    pub const FAULT: u32 = 532;
    pub const WHERE: u32 = 536;
    /// Where the functions called by address were last found: an address and a place in the table.
    pub const FOUND: u32 = 1024;
    pub const FOUND_MASK: i32 = 2047;
}

/// What the host does for a function. In the order they are imported.
pub const MISS: u32 = 0;
pub const FIND: u32 = 1;
pub const SYSCALL: u32 = 2;
pub const STOP: u32 = 3;
pub const HELP: u32 = 4;
pub const WROTE: u32 = 5;
/// And two of the module's own: the high half of a product.
pub const MULHU: u32 = 6;
pub const MULHS: u32 = 7;
pub const FIRST: u32 = 8;

/// A byte for every 64 of the program's, above where it has any: whether code it
/// wrote itself was translated there.
pub const WRITTEN: u32 = 0xec00_0000;
/// From here up is memory that processes have in common, but for the last 64 KB. In a `guarded` program it is
/// another WebAssembly memory, and every address that may be there is looked at. So is whether it is
/// under 64 KB, where nothing ever is: what comes after the last address is the first, so that one question asks both.
pub const COMMON: u32 = 0xf400_0000;
const SPAN: i32 = COMMON.wrapping_neg() as i32;
/// What is looked at: nothing; whether it is under 64 KB, in code that the program made as it ran (in Java no other asks
/// for what is nowhere) or in all of it (Go's); or both.
#[derive(Default, Clone, Copy, PartialEq)]
pub enum Guard { #[default] None, Made, Nulls, All }

pub mod help {
    pub const CPUID: i32 = 0;
    pub const RDTSC: i32 = 1;
    pub const DIV: i32 = 2;
    pub const IDIV: i32 = 3;
    pub const CMPXCHG16B: i32 = 4;
    pub const X87: i32 = 5;
    pub const XGETBV: i32 = 6;
    pub const FXSAVE: i32 = 7;
    pub const FXRSTOR: i32 = 8;
}

pub const S: u32 = 0;
/// The other parameter: how much of the host's stack there is yet, in bytes, or so.
pub const LEFT: u32 = 1;
const CF: usize = 0;
const PF: usize = 1;
const ZF: usize = 2;
const SF: usize = 3;
const OF: usize = 4;
pub const FLAGS: u64 = 0x1f << 32;

const RAX: usize = 0;
const RCX: usize = 1;
const RDX: usize = 2;
const RBX: usize = 3;
const RSP: usize = 4;
const RBP: usize = 5;
const RSI: usize = 6;
const RDI: usize = 7;

/// The last thing that set the flags, kept as what it was done to: most are
/// asked one question, by the next instruction. Its numbers are locals.
#[derive(Clone, Copy, Debug)]
enum Flags {
    /// In the locals for them.
    Kept,
    Sub { w: u32, a: u32, b: u32 },
    Add { w: u32, a: u32, b: u32, r: u32 },
    Logic { w: u32, r: u32 },
    /// ZF, SF and PF are the result's, CF is kept, and OF is kept or this instruction's.
    Result { w: u32, r: u32, of: Of },
    Float { w: u32, a: u32, b: u32 },
}
#[derive(Clone, Copy, Debug)]
enum Of { Kept, Inc, Dec }

#[derive(Clone, Copy)]
enum Place { Reg(Register), Mem(u32, u32) }

pub struct Body {
    pub code: Code,
    pub used: u64,
    pub set: u64,
    pub end: End,
    /// It may stop on the way: with `Emit::fault` the address it was at.
    pub faults: bool,
    /// The registers that are surely no null after it, nor near one.
    pub looked: u64,
}

/// The locals of one function, and the block being written.
pub struct Emit<'a> {
    pub c: Code,
    pub types: Vec<u8>,
    place: [Option<u32>; 48],
    used: u64,
    set: u64,
    flags: Flags,
    free: Vec<(u8, u32)>,
    held: Vec<(u8, u32)>,
    /// Where a jump by address goes, or a `ret`; the answer to a jump's condition; a table's index.
    pub to: u32,
    pub cond: u32,
    pub index: u32,
    mem: &'a mut dyn Bytes,
    /// Code the program wrote as it ran, and may write again.
    jit: bool,
    guard: Guard,
    /// Of the instruction there is: what it asks for is surely where the program's own things are.
    plain: bool,
    at: u32,
    start: u32,
    /// Where it stopped, if it did: how far into the block, times 4096, and `off`; and after that the address without it.
    pub fault: u32,
    faults: bool,
    /// What is added to the address by the access itself; the one register the address is from, and the registers that
    /// were looked at since they were written: what is near them needs no look any more.
    off: u32,
    base: Option<usize>,
    looked: u64,
}

pub fn flag_bits(iced: u32) -> u8 {
    let mut m = 0;
    for (k, b) in [RflagsBits::CF, RflagsBits::PF, RflagsBits::ZF, RflagsBits::SF, RflagsBits::OF].into_iter().enumerate() {
        if iced & b != 0 { m |= 1 << k }
    }
    m
}

fn num(r: Register) -> usize { r.full_register().number() }

impl<'a> Emit<'a> {
    pub fn new(mem: &'a mut dyn Bytes, jit: bool, guard: Guard) -> Self {
        Emit { c: Code::default(), types: vec![I32; if guard == Guard::None { 3 } else { 5 }], place: [None; 48], used: 0, set: 0, flags: Flags::Kept, free: vec![], held: vec![], to: 2, cond: 3, index: 4, mem, jit, guard, plain: false, at: 0, start: 0, fault: 5, faults: false, off: 0, base: None, looked: 0 }
    }

    // ---- locals ----

    fn new_local(&mut self, ty: u8) -> u32 {
        self.types.push(ty);
        self.types.len() as u32 + LEFT
    }
    /// The local of a register: 0–15 the general ones, 16–31 xmm, 32–36 flags, 40 and 41 fs and gs.
    pub fn local(&mut self, bit: usize) -> u32 {
        if let Some(l) = self.place[bit] { return l }
        let ty = match bit { 0..=15 => I64, 16..=31 => V128, _ => I32 };
        let l = self.new_local(ty);
        self.place[bit] = Some(l);
        l
    }
    fn r(&mut self, bit: usize) -> u32 {
        if self.set >> bit & 1 == 0 { self.used |= 1 << bit }
        self.local(bit)
    }
    fn w(&mut self, bit: usize) -> u32 {
        self.set |= 1 << bit;
        self.looked &= !(1 << bit);
        if self.base == Some(bit) { self.base = None }
        self.local(bit)
    }
    /// A number for as long as this instruction, or as the flags that need it.
    fn tmp(&mut self, ty: u8) -> u32 {
        let l = match self.free.iter().rposition(|(t, _)| *t == ty) {
            Some(k) => self.free.swap_remove(k).1,
            None => self.new_local(ty),
        };
        self.held.push((ty, l));
        l
    }
    fn end_instruction(&mut self) {
        let keep = match self.flags {
            Flags::Kept => [0; 3],
            Flags::Sub { a, b, .. } | Flags::Float { a, b, .. } => [a, b, 0],
            Flags::Add { a, b, r, .. } => [a, b, r],
            Flags::Logic { r, .. } | Flags::Result { r, .. } => [r, 0, 0],
        };
        let mut k = 0;
        while k < self.held.len() {
            if keep.contains(&self.held[k].1) { k += 1 } else { let l = self.held.swap_remove(k); self.free.push(l) }
        }
    }

    // ---- by width ----

    fn ty(w: u32) -> u8 { if w == 8 { I64 } else { I32 } }
    /// The instruction for 32 bits or fewer, or the one for 64.
    fn o(&mut self, w: u32, narrow: u8, wide: u8) -> &mut Code { self.c.op(if w == 8 { wide } else { narrow }) }
    fn k(&mut self, w: u32, v: i64) {
        if w == 8 { self.c.i64(v); } else { self.c.i32(match w { 1 => v as u8 as i32, 2 => v as u16 as i32, _ => v as i32 }); }
    }
    fn mask(&mut self, w: u32) {
        if w < 4 { self.c.i32(if w == 1 { 0xff } else { 0xffff }).op(0x71); }
    }
    fn signed(&mut self, w: u32) {
        match w { 1 => { self.c.op(0xc0); } 2 => { self.c.op(0xc1); } _ => {} }
    }
    /// The top bit, as 0 or 1.
    fn top(&mut self, w: u32) {
        self.k(w, w as i64 * 8 - 1);
        self.o(w, 0x76, 0x88);
        if w == 8 { self.c.op(0xa7); }
    }

    // ---- memory and operands ----

    fn put_reg32(&mut self, r: Register) {
        let l = self.r(num(r));
        self.c.get(l).op(0xa7);
    }
    /// The address of an instruction's memory operand, its low 32 bits, and what is
    /// left to add. Under a page, it is added in the access, where it cannot come
    /// round to 0: what is there belongs to nobody.
    fn address(&mut self, i: &Instruction) -> u32 {
        let mut any = false;
        let disp = i.memory_displacement64();
        self.off = if disp < 4096 { disp as u32 } else { 0 };
        let one = i.memory_base() != Register::None && !i.is_ip_rel_memory_operand() && i.memory_index() == Register::None && i.segment_prefix() == Register::None;
        self.base = (one && (disp as i64).unsigned_abs() < 4096).then(|| num(i.memory_base()));
        if i.memory_base() != Register::None && !i.is_ip_rel_memory_operand() {
            self.put_reg32(i.memory_base());
            any = true;
        }
        if i.memory_index() != Register::None {
            self.put_reg32(i.memory_index());
            let s = i.memory_index_scale().trailing_zeros();
            if s > 0 { self.c.i32(s as i32).op(0x74); }
            if any { self.c.op(0x6a); }
            any = true;
        }
        if let Some(seg) = match i.segment_prefix() { Register::FS => Some(40), Register::GS => Some(41), _ => None } {
            let l = self.r(seg);
            self.c.get(l);
            if any { self.c.op(0x6a); }
            any = true;
        }
        if !any { self.c.i32(disp as i32); return 0 }
        if disp < 4096 { return disp as u32 }
        self.c.i32(disp as i32).op(0x6a);
        0
    }
    fn place(&mut self, i: &Instruction, k: u32) -> Place {
        if i.op_kind(k) == OpKind::Register { return Place::Reg(i.op_register(k)) }
        let off = self.address(i);
        let l = self.tmp(I32);
        self.c.set(l);
        Place::Mem(l, off)
    }
    /// Whether what an instruction names needs no look: by the stack pointer, a thread's own, or an address that is written there.
    fn is_plain(i: &Instruction) -> bool {
        let (base, seg) = (i.memory_base(), i.segment_prefix());
        if i.is_string_instruction() { return false }
        if matches!(seg, Register::FS | Register::GS) { return true }
        if i.memory_index() != Register::None { return false }
        base == Register::RSP || (base == Register::None || i.is_ip_rel_memory_operand()) && (0x10000..COMMON as u64).contains(&(i.memory_displacement64() & 0xffff_ffff))
    }
    /// One thing done to the program's memory: `access` writes it, for an address and then `args` on the stack, and leaves a `res`.
    fn on(&mut self, args: &[u8], res: u8, access: impl Fn(&mut Code)) {
        if self.guard == Guard::None || self.plain { access(&mut self.c); return }
        if matches!(self.guard, Guard::Nulls | Guard::Made) {
            if let Some(b) = self.base { if self.looked >> b & 1 == 1 { access(&mut self.c); return } self.looked |= 1 << b }
            let held: Vec<u32> = args.iter().map(|&t| self.tmp(t)).collect();
            for &l in held.iter().rev() { self.c.set(l); }
            let t = self.fault + 1;
            self.c.tee(t);
            self.null();
            self.c.get(t);
            for &l in &held { self.c.get(l); }
            access(&mut self.c);
            return;
        }
        let held: Vec<u32> = args.iter().map(|&t| self.tmp(t)).collect();
        for &l in held.iter().rev() { self.c.set(l); }
        let (t, z) = (self.tmp(I32), self.tmp(I32));
        self.c.tee(t);
        self.look(z);
        self.c.if_(res);
        self.nowhere(t, z);
        self.c.get(z);
        for &l in &held { self.c.get(l); }
        self.c.2 = true;
        access(&mut self.c);
        self.c.2 = false;
        self.c.else_().get(t);
        for &l in &held { self.c.get(l); }
        access(&mut self.c);
        self.c.end();
    }
    /// Is the address on the stack one of the two kinds? `z` is where it is in the memory in common, if it is there.
    fn look(&mut self, z: u32) { self.c.i32(SPAN).op(0x6a).tee(z).i32(SPAN + 0x10000).op(0x49); }
    /// Is the address on the stack under 64 KB? It is in its own local too. Then this is as far as it goes.
    fn null(&mut self) { self.here(); let d = self.c.1; self.c.i32(0x10000).op(0x49).opn(0x0d, d); }
    fn here(&mut self) { self.faults = true; let (k, l) = ((self.at - self.start) << 12 | self.off, self.fault); self.c.i32(k as i32).set(l); }
    /// It is one of them, `t`. If of the first 64 KB, this is as far as it goes.
    fn nowhere(&mut self, t: u32, z: u32) {
        self.here();
        let (d, l) = (self.c.1, self.fault + 1);
        self.c.get(t).set(l).get(z).i32(SPAN).op(0x4f).opn(0x0d, d);
    }
    fn load_op(&mut self, w: u32, off: u32) {
        self.on(&[], Self::ty(w), |c| { c.mem(match w { 1 => 0x2d, 2 => 0x2f, 4 => 0x28, _ => 0x29 }, off); });
    }
    fn store_op(&mut self, w: u32, off: u32) {
        self.on(&[Self::ty(w)], VOID, |c| { c.mem(match w { 1 => 0x3a, 2 => 0x3b, 4 => 0x36, _ => 0x37 }, off); });
    }
    /// `n` bytes from one place to another, all at once; or, with no `from`, the byte `of` over and over.
    fn bulk(&mut self, n: u32, back: Option<u32>, of: Option<u32>) {
        let (to, from) = (self.tmp(I32), self.tmp(I32));
        for (l, r) in [(to, RDI), (from, RSI)] {
            if l == from && of.is_some() { break }
            self.get_low(r, 4);
            if let Some(b) = back { self.c.get(b).op(0xa7).op(0x6b); }
            self.c.set(l);
        }
        let write = |e: &mut Self, a: u32, b: u32, x: u8, y: u8| { e.c.get(a).get(b).get(n).op(0xa7); if of.is_some() { e.c.fill(x); } else { e.c.copy(x, y); } };
        let src = of.unwrap_or(from);
        if matches!(self.guard, Guard::Nulls | Guard::Made) {
            self.c.get(n).op(0x50).op(0x45).if_(VOID).get(to);
            let l = self.fault + 1;
            self.c.tee(l);
            self.null();
            if of.is_none() { self.c.get(from).tee(l); self.null(); }
            self.c.end();
        }
        if self.guard != Guard::All { write(self, to, src, 0, 0); return }
        let (z, y) = (self.tmp(I32), self.tmp(I32));
        // Of nothing no address matters
        self.c.get(n).op(0x50).op(0x45).if_(VOID).get(to);
        self.look(z);
        self.c.if_(VOID);
        self.nowhere(to, z);
        if of.is_none() {
            self.c.get(from);
            self.look(y);
            self.c.if_(VOID);
            self.nowhere(from, y);
            write(self, z, y, 1, 1);
            self.c.else_();
        }
        write(self, z, src, 1, 0);
        if of.is_none() { self.c.end(); }
        self.c.else_();
        if of.is_none() {
            self.c.get(from);
            self.look(y);
            self.c.if_(VOID);
            self.nowhere(from, y);
            write(self, to, y, 0, 1);
            self.c.else_();
        }
        write(self, to, src, 0, 0);
        if of.is_none() { self.c.end(); }
        self.c.end().end();
    }
    fn get_reg(&mut self, r: Register, w: u32) {
        let l = self.r(num(r));
        self.c.get(l);
        if w == 8 { return }
        self.c.op(0xa7);
        if matches!(r, Register::AH | Register::BH | Register::CH | Register::DH) { self.c.i32(8).op(0x76); }
        self.mask(w);
    }
    /// What is on the stack into a register: 32 bits clear the rest, fewer leave it.
    fn set_reg(&mut self, r: Register, w: u32) {
        let n = num(r);
        match w {
            8 => {}
            4 => { self.c.op(0xad); }
            _ => {
                let high = matches!(r, Register::AH | Register::BH | Register::CH | Register::DH);
                let m: i64 = if w == 1 { 0xff } else { 0xffff };
                self.c.op(0xad).i64(m).op(0x83);
                if high { self.c.i64(8).op(0x86); }
                let l = self.r(n);
                self.c.get(l).i64(!(m << if high { 8 } else { 0 })).op(0x83).op(0x84);
            }
        }
        let l = self.w(n);
        self.c.set(l);
    }
    fn load(&mut self, p: Place, w: u32) {
        match p { Place::Reg(r) => self.get_reg(r, w), Place::Mem(l, off) => { self.c.get(l); self.load_op(w, off) } }
    }
    fn store(&mut self, p: Place, w: u32) {
        match p {
            Place::Reg(r) => self.set_reg(r, w),
            Place::Mem(l, off) => { let v = self.tmp(Self::ty(w)); self.c.set(v).get(l).get(v); self.store_op(w, off); if w >= 4 { let t = self.tmp(I32); self.c.get(l).set(t); self.wrote(t, off, w as i32) } }
        }
    }
    /// After 16 bytes went to an address: were they over code of the program's own making?
    /// New code comes by memcpy, whose stores are these; its own code writes no code.
    fn wrote(&mut self, at: u32, off: u32, len: i32) {
        if self.jit { return }
        self.c.get(at);
        if off != 0 { self.c.i32(off as i32).op(0x6a).tee(at); }
        self.c.i32(6).op(0x76).mem(0x2f, WRITTEN).if_(VOID).get(at).i32(len).opn(0x10, WROTE).end();
    }
    fn width(i: &Instruction, k: u32) -> u32 {
        match i.op_kind(k) { OpKind::Register => i.op_register(k).size() as u32, OpKind::Memory => i.memory_size().size() as u32, _ if k > 0 => Self::width(i, 0), _ => 8 }
    }
    /// An operand, as an i32 with nothing above its width, or an i64.
    fn read(&mut self, i: &Instruction, k: u32, w: u32) {
        match i.op_kind(k) {
            OpKind::Register => self.get_reg(i.op_register(k), w),
            OpKind::Memory => { let off = self.address(i); self.load_op(w, off) }
            _ => self.k(w, i.immediate(k) as i64),
        }
    }
    fn read_tmp(&mut self, i: &Instruction, k: u32, w: u32) -> u32 {
        self.read(i, k, w);
        let l = self.tmp(Self::ty(w));
        self.c.set(l);
        l
    }
    fn get_low(&mut self, n: usize, w: u32) {
        let l = self.r(n);
        self.c.get(l);
        if w < 8 { self.c.op(0xa7); self.mask(w); }
    }
    fn set_low(&mut self, n: usize, w: u32) {
        let r = [Register::RAX, Register::RCX, Register::RDX, Register::RBX][n];
        self.set_reg(r, w);
    }

    // ---- flags ----

    fn result(&mut self, w: u32, a: u32, b: u32) {
        self.c.get(a).get(b);
        self.o(w, 0x6b, 0x7d);
        self.mask(w);
    }
    /// One of CF, PF, ZF, SF, OF as 0 or 1.
    fn flag(&mut self, f: usize) {
        if let Flags::Kept = self.flags { let l = self.r(32 + f); self.c.get(l); return }
        match (self.flags, f) {
            (Flags::Result { .. }, CF) | (Flags::Result { of: Of::Kept, .. }, OF) => { let l = self.r(32 + f); self.c.get(l); }
            (Flags::Sub { w, a, b }, CF) => { self.c.get(a).get(b); self.o(w, 0x49, 0x54); }
            (Flags::Sub { w, a, b }, ZF) => { self.c.get(a).get(b); self.o(w, 0x46, 0x51); }
            (Flags::Sub { w, a, b }, SF) => { self.result(w, a, b); self.top(w) }
            (Flags::Sub { w, a, b }, PF) => { self.result(w, a, b); self.parity(w) }
            (Flags::Sub { w, a, b }, _) => {
                self.c.get(a).get(b); self.o(w, 0x73, 0x85);
                self.c.get(a); self.result(w, a, b); self.o(w, 0x73, 0x85);
                self.o(w, 0x71, 0x83); self.top(w)
            }
            (Flags::Add { w, a, r, .. }, CF) => { self.c.get(r).get(a); self.o(w, 0x49, 0x54); }
            (Flags::Add { w, a, b, r }, OF) => {
                self.c.get(a).get(r); self.o(w, 0x73, 0x85); self.c.get(b).get(r); self.o(w, 0x73, 0x85);
                self.o(w, 0x71, 0x83); self.top(w)
            }
            (Flags::Logic { .. }, CF | OF) => { self.c.i32(0); }
            (Flags::Add { w, r, .. } | Flags::Logic { w, r } | Flags::Result { w, r, .. }, ZF) => { self.c.get(r); self.o(w, 0x45, 0x50); }
            (Flags::Add { w, r, .. } | Flags::Logic { w, r } | Flags::Result { w, r, .. }, SF) => { self.c.get(r); self.top(w) }
            (Flags::Add { w, r, .. } | Flags::Logic { w, r } | Flags::Result { w, r, .. }, PF) => { self.c.get(r); self.parity(w) }
            (Flags::Result { w, r, of }, _) => {
                let most = if w == 8 { i64::MIN } else { 1 << (w * 8 - 1) };
                self.c.get(r); self.k(w, if let Of::Inc = of { most } else { most.wrapping_sub(1) }); self.o(w, 0x46, 0x51);
            }
            (Flags::Float { w, a, b }, CF) => { self.c.get(a).get(b).op(if w == 8 { 0x66 } else { 0x60 }).op(0x45); }
            (Flags::Float { w, a, b }, ZF) => { let ne = if w == 8 { [0x63, 0x64] } else { [0x5d, 0x5e] }; self.c.get(a).get(b).op(ne[0]).get(a).get(b).op(ne[1]).op(0x72).op(0x45); }
            (Flags::Float { w, a, b }, PF) => { let ne = if w == 8 { 0x62 } else { 0x5c }; self.c.get(a).get(a).op(ne).get(b).get(b).op(ne).op(0x72); }
            (Flags::Float { .. }, _) => { self.c.i32(0); }
            _ => unreachable!(),
        }
    }
    fn parity(&mut self, w: u32) {
        if w == 8 { self.c.op(0xa7); }
        self.c.i32(0xff).op(0x71).op(0x69).i32(1).op(0x71).op(0x45);
    }
    /// Whether a condition holds, as 0 or 1.
    fn holds(&mut self, cc: ConditionCode) {
        use ConditionCode as C;
        let (yes, other) = match cc {
            C::o | C::no => (C::o, C::no),
            C::b | C::ae => (C::b, C::ae),
            C::e | C::ne => (C::e, C::ne),
            C::be | C::a => (C::be, C::a),
            C::s | C::ns => (C::s, C::ns),
            C::p | C::np => (C::p, C::np),
            C::l | C::ge => (C::l, C::ge),
            _ => (C::le, C::g),
        };
        let mut not = cc == other;
        match (self.flags, yes) {
            (Flags::Sub { w, a, b }, C::b | C::be | C::l | C::le | C::e) => {
                let sign = matches!(yes, C::l | C::le);
                self.c.get(a);
                if sign { self.signed(w) }
                self.c.get(b);
                if sign { self.signed(w) }
                match (yes, not) {
                    (C::b, false) => self.o(w, 0x49, 0x54),
                    (C::b, true) => self.o(w, 0x4f, 0x5a),
                    (C::be, false) => self.o(w, 0x4d, 0x58),
                    (C::be, true) => self.o(w, 0x4b, 0x56),
                    (C::l, false) => self.o(w, 0x48, 0x53),
                    (C::l, true) => self.o(w, 0x4e, 0x59),
                    (C::le, false) => self.o(w, 0x4c, 0x57),
                    (C::le, true) => self.o(w, 0x4a, 0x55),
                    (_, false) => self.o(w, 0x46, 0x51),
                    (_, true) => self.o(w, 0x47, 0x52),
                };
                not = false;
            }
            (Flags::Logic { w, r }, C::le) => {
                self.c.get(r);
                self.signed(w);
                self.k(w, 0);
                if not { self.o(w, 0x4a, 0x55) } else { self.o(w, 0x4c, 0x57) };
                not = false;
            }
            (Flags::Logic { .. }, C::l) => self.flag(SF),
            (Flags::Logic { .. }, C::be) => self.flag(ZF),
            (Flags::Float { w, a, b }, C::b | C::be) => {
                // As the question it was: not less, and not unordered either
                self.c.get(a).get(b).op(match (w, yes) { (8, C::b) => 0x66, (8, _) => 0x64, (_, C::b) => 0x60, _ => 0x5e });
                not = !not;
            }
            (_, C::o) => self.flag(OF),
            (_, C::b) => self.flag(CF),
            (_, C::e) => self.flag(ZF),
            (_, C::s) => self.flag(SF),
            (_, C::p) => self.flag(PF),
            (_, C::be) => { self.flag(CF); self.flag(ZF); self.c.op(0x72); }
            (_, C::l) => { self.flag(SF); self.flag(OF); self.c.op(0x73); }
            _ => { self.flag(SF); self.flag(OF); self.c.op(0x73); self.flag(ZF); self.c.op(0x72); }
        }
        if not { self.c.op(0x45); }
    }
    /// Put these flags in their locals: somebody wants them after what comes next.
    fn settle(&mut self, need: u8) {
        for f in 0..5 {
            if need >> f & 1 == 0 { continue }
            let there = matches!((self.flags, f), (Flags::Kept, _) | (Flags::Result { .. }, CF) | (Flags::Result { of: Of::Kept, .. }, OF));
            if there { self.r(32 + f); continue }
            self.flag(f);
            let l = self.tmp(I32);
            self.c.set(l);
            self.held.push((I32, l)); // stays apart from the rest until all are made
        }
        // Each was made from what the others were: now, all at once
        if let Flags::Kept = self.flags { return }
        let mut made: Vec<u32> = Vec::new();
        for f in (0..5).rev() {
            if need >> f & 1 == 0 { continue }
            let there = matches!((self.flags, f), (Flags::Result { .. }, CF) | (Flags::Result { of: Of::Kept, .. }, OF));
            if there { continue }
            self.held.pop();
            made.push(self.held.pop().unwrap().1);
            let t = *made.last().unwrap();
            let l = self.w(32 + f);
            self.c.get(t).set(l);
        }
        for t in made { self.free.push((I32, t)) }
        self.flags = Flags::Kept;
    }
    fn set_flag(&mut self, f: usize) { let l = self.w(32 + f); self.c.set(l); }

    // ---- blocks ----

    /// `looked`: what was looked at on every way here.
    pub fn block(&mut self, b: &Block, need: &[u8], after: u8, looked: u64) -> Body {
        self.c = Code::default();
        (self.used, self.set, self.flags, self.faults) = (0, 0, Flags::Kept, false);
        (self.looked, self.start) = (looked, b.at);
        self.end_instruction();
        let mut end = b.end.clone();
        let table = match b.end { End::Table { index, at, .. } => Some((index, at)), _ => None };
        for (n, i) in b.code.iter().enumerate() {
            if let Some((index, at)) = table { if at == n { self.table_index(index) } }
            // Go's compiler asks for itself whether a pointer is null before it goes into what is there by a number
            let plain = Self::is_plain(i) || self.guard == Guard::Nulls && i.memory_index() != Register::None && !i.is_string_instruction();
            (self.at, self.plain, self.off, self.base) = (i.ip32(), plain, 0, None);
            let last = n + 1 == b.code.len();
            if last && self.ending(i, &b.end) { self.end_instruction(); continue }
            if !self.instruction(i, need[n]) {
                end = End::Stop(i.ip32());
                break;
            }
            self.end_instruction();
        }
        match end {
            End::Call { ret, .. } | End::CallAt { ret, .. } => { self.push_value(|e| { e.c.i64(ret as i64); }); }
            End::Syscall { next, .. } => { let l = self.w(RCX); self.c.i64(next as i64).set(l); let l = self.w(11); self.c.i64(0x202).set(l); }
            _ => {}
        }
        self.settle(after);
        self.end_instruction();
        Body { code: std::mem::take(&mut self.c), used: self.used, set: self.set, end, faults: self.faults, looked: self.looked }
    }
    fn table_index(&mut self, r: Register) {
        self.put_reg32(r);
        let l = self.index;
        self.c.set(l);
    }
    /// The instruction a block ends in, as far as it is worked out before it goes.
    fn ending(&mut self, i: &Instruction, end: &End) -> bool {
        match end {
            End::If(..) => {
                match i.mnemonic() {
                    Mnemonic::Jrcxz => { let l = self.r(RCX); self.c.get(l).op(0x50); }
                    Mnemonic::Jecxz => { self.get_low(RCX, 4); self.c.op(0x45); }
                    Mnemonic::Loop | Mnemonic::Loope | Mnemonic::Loopne => {
                        let l = self.r(RCX);
                        self.c.get(l).i64(1).op(0x7d);
                        let l = self.w(RCX);
                        self.c.tee(l).op(0x50).op(0x45);
                        if i.mnemonic() != Mnemonic::Loop { self.holds(if i.mnemonic() == Mnemonic::Loope { ConditionCode::e } else { ConditionCode::ne }); self.c.op(0x71); }
                    }
                    _ => self.holds(i.condition_code()),
                }
                let l = self.cond;
                self.c.set(l);
                true
            }
            End::CallAt { .. } | End::JumpAt(_) | End::Table { .. } => {
                self.read(i, 0, 8);
                let l = self.to;
                self.c.op(0xa7).set(l);
                true
            }
            End::Return(_) => {
                let sp = self.r(RSP);
                let l = self.to;
                self.c.get(sp).op(0xa7).mem(0x28, 0).set(l);
                let more = if i.op_count() > 0 { i.immediate(0) as i64 } else { 0 };
                self.c.get(sp).i64(8 + more).op(0x7c);
                let sp = self.w(RSP);
                self.c.set(sp);
                true
            }
            _ => false,
        }
    }

    // ---- instructions ----

    fn push_value(&mut self, value: impl FnOnce(&mut Self)) {
        value(self);
        let v = self.tmp(I64);
        self.c.set(v);
        let sp = self.r(RSP);
        self.c.get(sp).i64(8).op(0x7d);
        let sp = self.w(RSP);
        self.c.tee(sp).op(0xa7).get(v).mem(0x37, 0);
    }
    fn pop_value(&mut self) {
        let sp = self.r(RSP);
        self.c.get(sp).op(0xa7).mem(0x29, 0);
        let v = self.tmp(I64);
        self.c.set(v).get(sp).i64(8).op(0x7c);
        let sp = self.w(RSP);
        self.c.set(sp).get(v);
    }
    /// An atomic on memory, by its number for i32; the others are at fixed steps from it.
    fn rmw(&mut self, base: u8, w: u32, off: u32) {
        let (n, align) = match w { 1 => (base + 2, 0), 2 => (base + 3, 1), 4 => (base, 2), _ => (base + 1, 3) };
        let ty = Self::ty(w);
        self.on(&[ty, ty][base as usize / 0x48 ^ 1..], ty, |c| { c.atomic(n, align, off); });
    }

    /// add, or, adc, sbb, and, sub, xor, cmp, test
    fn arithmetic(&mut self, i: &Instruction, need: u8) {
        use Mnemonic::*;
        let (m, w) = (i.mnemonic(), Self::width(i, 0));
        // Nothing of the register is in the answer
        if matches!(m, Xor | Sub) && i.op1_kind() == OpKind::Register && i.op0_kind() == OpKind::Register && i.op0_register() == i.op1_register() && w >= 4 {
            let l = self.w(num(i.op0_register()));
            self.c.i64(0).set(l);
            if need != 0 { let r = self.tmp(I32); self.c.i32(0).set(r); self.flags = Flags::Logic { w: 4, r } }
            return;
        }
        if matches!(m, Adc | Sbb) { return self.carried(i, need, m == Adc, w) }
        let ty = Self::ty(w);
        let keep = !matches!(m, Cmp | Test);
        let (n32, n64) = match m { Add => (0x6a, 0x7c), Or => (0x72, 0x84), And | Test => (0x71, 0x83), Xor => (0x73, 0x85), _ => (0x6b, 0x7d) };
        if matches!(m, Test) && i.op0_kind() == OpKind::Register && i.op1_kind() == OpKind::Register && i.op0_register() == i.op1_register() {
            let r = self.read_tmp(i, 0, w);
            self.flags = Flags::Logic { w, r };
            return;
        }
        if keep && need == 0 && !i.has_lock_prefix() {
            let p = self.place(i, 0);
            self.load(p, w);
            self.read(i, 1, w);
            self.o(w, n32, n64);
            self.store(p, w);
            return;
        }
        let p = self.place(i, 0);
        let (a, b);
        if i.has_lock_prefix() {
            let Place::Mem(l, off) = p else { unreachable!() };
            b = self.read_tmp(i, 1, w);
            self.c.get(l).get(b);
            self.rmw(match m { Add => 0x1e, Sub => 0x25, And => 0x2c, Or => 0x33, _ => 0x3a }, w, off);
            a = self.tmp(ty);
            self.c.set(a);
            if need == 0 { return }
        } else {
            self.load(p, w);
            a = self.tmp(ty);
            self.c.set(a);
            b = self.read_tmp(i, 1, w);
        }
        if matches!(m, Cmp) { self.flags = Flags::Sub { w, a, b }; return }
        self.c.get(a).get(b);
        self.o(w, n32, n64);
        if matches!(m, Add | Sub) { self.mask(w) }
        let r = self.tmp(ty);
        self.c.set(r);
        if keep && !i.has_lock_prefix() { self.c.get(r); self.store(p, w) }
        self.flags = match m { Add => Flags::Add { w, a, b, r }, Sub => Flags::Sub { w, a, b }, _ => Flags::Logic { w, r } };
    }
    /// adc and sbb: the one flag they read is where it was.
    fn carried(&mut self, i: &Instruction, need: u8, adc: bool, w: u32) {
        let ty = Self::ty(w);
        self.flag(CF);
        let c = self.tmp(I32);
        self.c.set(c);
        let p = self.place(i, 0);
        self.load(p, w);
        let a = self.tmp(ty);
        self.c.set(a);
        let b = self.read_tmp(i, 1, w);
        self.c.get(a).get(b);
        if adc { self.o(w, 0x6a, 0x7c) } else { self.o(w, 0x6b, 0x7d) };
        self.c.get(c);
        if w == 8 { self.c.op(0xad); }
        if adc { self.o(w, 0x6a, 0x7c) } else { self.o(w, 0x6b, 0x7d) };
        self.mask(w);
        let r = self.tmp(ty);
        self.c.set(r).get(r);
        self.store(p, w);
        if need == 0 { return }
        // Carried: less than what it began as; or the same, with one brought in
        if adc { self.c.get(r).get(a) } else { self.c.get(a).get(b) };
        self.o(w, 0x49, 0x54);
        if adc { self.c.get(r).get(a) } else { self.c.get(a).get(b) };
        self.o(w, 0x46, 0x51).get(c).op(0x71).op(0x72);
        self.set_flag(CF);
        self.c.get(a);
        self.c.get(if adc { r } else { b });
        self.o(w, 0x73, 0x85);
        self.c.get(if adc { b } else { a }).get(r);
        self.o(w, 0x73, 0x85);
        self.o(w, 0x71, 0x83);
        self.top(w);
        self.set_flag(OF);
        self.flags = Flags::Result { w, r, of: Of::Kept };
    }

    fn shift(&mut self, i: &Instruction, need: u8) -> bool {
        use Mnemonic::*;
        let (m, w) = (i.mnemonic(), Self::width(i, 0));
        let bits = w as i32 * 8;
        let turn = matches!(m, Rol | Ror);
        let by = if matches!(i.op1_kind(), OpKind::Register) { None } else { Some((i.immediate(1) as i32) & if w == 8 { 63 } else { 31 }) };
        if by == Some(0) {
            if w == 4 { if let OpKind::Register = i.op0_kind() { self.read(i, 0, 4); self.set_reg(i.op0_register(), 4) } }
            return true;
        }
        if turn && by.is_some_and(|k| k % bits == 0) && need != 0 { return false }
        // Of a number in a register nothing happens to the flags, or not by a 0
        if need != 0 { self.settle(if by.is_none() || turn { need } else { 0 }) }
        let ty = Self::ty(w);
        let p = self.place(i, 0);
        self.load(p, w);
        if m == Sar { self.signed(w) }
        let a = self.tmp(ty);
        self.c.set(a);
        // The count as i32, and as the shift wants it
        let n = self.tmp(I32);
        match by { Some(k) => { self.c.i32(k); } None => { self.get_low(RCX, 1); self.c.i32(if w == 8 { 63 } else { 31 }).op(0x71); } }
        self.c.set(n);
        let count = |e: &mut Self| { e.c.get(n); if w == 8 { e.c.op(0xad); } };
        if turn && w < 4 {
            // As many copies side by side, turned
            self.c.get(a).get(a).i32(bits).op(0x74).op(0x72);
            if w == 1 { let t = self.tmp(I32); self.c.tee(t).get(t).i32(16).op(0x74).op(0x72); }
            self.c.get(n).op(if m == Rol { 0x77 } else { 0x78 });
        } else {
            self.c.get(a);
            count(self);
            match m { Shl | Sal => self.o(w, 0x74, 0x86), Shr => self.o(w, 0x76, 0x88), Sar => self.o(w, 0x75, 0x87), Rol => self.o(w, 0x77, 0x89), _ => self.o(w, 0x78, 0x8a) };
        }
        self.mask(w);
        let r = self.tmp(ty);
        self.c.set(r).get(r);
        self.store(p, w);
        if need == 0 { return true }
        let sometimes = by.is_none();
        if sometimes { for f in 0..5 { if need >> f & 1 == 1 { self.r(32 + f); } } self.c.get(n).if_(VOID); }
        if need >> CF & 1 == 1 {
            match m {
                Rol => { self.c.get(r); if w == 8 { self.c.op(0xa7); } self.c.i32(1).op(0x71); }
                Ror => { self.c.get(r); self.top(w); if w < 4 { self.c.i32(1).op(0x71); } }
                Shl | Sal => {
                    // The last bit out: counted in 64 bits, where a narrow one is still there
                    if w == 8 { self.c.get(a).i64(64).get(n).op(0xad).op(0x7d).op(0x88).op(0xa7); }
                    else { self.c.get(a).op(0xad).get(n).op(0xad).op(0x86).i64(bits as i64).op(0x88).op(0xa7); }
                    self.c.i32(1).op(0x71);
                }
                _ => { self.c.get(a).get(n).i32(1).op(0x6b); if w == 8 { self.c.op(0xad); } if m == Sar { self.o(w, 0x75, 0x87) } else { self.o(w, 0x76, 0x88) }; if w == 8 { self.c.op(0xa7); } self.c.i32(1).op(0x71); }
            }
            self.set_flag(CF);
        }
        if need >> OF & 1 == 1 {
            // Said only of a shift by one
            match m {
                Shl | Sal | Rol => { self.c.get(a).get(r); self.o(w, 0x73, 0x85); self.mask(w); self.top(w) }
                Shr => { self.c.get(a); self.top(w) }
                Sar => { self.c.i32(0); }
                _ => { self.c.get(r).get(r); self.k(w, 1); self.o(w, 0x74, 0x86); self.o(w, 0x73, 0x85); self.mask(w); self.top(w) }
            }
            self.set_flag(OF);
        }
        if sometimes {
            if !turn {
                self.flags = Flags::Result { w, r, of: Of::Kept };
                for f in [PF, ZF, SF] { if need >> f & 1 == 1 { self.flag(f); self.set_flag(f) } }
            }
            self.c.end();
            self.flags = Flags::Kept;
        } else if !turn {
            self.flags = Flags::Result { w, r, of: Of::Kept };
        } else {
            self.flags = Flags::Kept;
        }
        true
    }

    fn double_shift(&mut self, i: &Instruction, need: u8) {
        let (left, w) = (i.mnemonic() == Mnemonic::Shld, Self::width(i, 0));
        let bits = w as i64 * 8;
        let ty = Self::ty(w);
        if need != 0 { self.settle(need) }
        let p = self.place(i, 0);
        self.load(p, w);
        let (a, n) = (self.tmp(ty), self.tmp(ty));
        self.c.set(a);
        let b = self.read_tmp(i, 1, w);
        if i.op2_kind() == OpKind::Register { self.get_low(RCX, 1); if w == 8 { self.c.op(0xad); } } else { self.k(w, i.immediate(2) as i64) }
        self.k(w, if w == 8 { 63 } else { 31 });
        self.o(w, 0x71, 0x83).set(n);
        // By none, b would come in whole: it is shifted twice, once by one
        let (this, that) = if left { ((0x74, 0x86), (0x76, 0x88)) } else { ((0x76, 0x88), (0x74, 0x86)) };
        self.c.get(a).get(n);
        self.o(w, this.0, this.1);
        self.c.get(b);
        self.k(w, 1);
        self.o(w, that.0, that.1);
        self.k(w, bits - 1);
        self.c.get(n);
        self.o(w, 0x6b, 0x7d);
        self.o(w, that.0, that.1);
        self.o(w, 0x72, 0x84);
        self.mask(w);
        let r = self.tmp(ty);
        self.c.set(r).get(r);
        self.store(p, w);
        if need == 0 { return }
        for f in 0..5 { if need >> f & 1 == 1 { self.r(32 + f); } }
        self.c.get(n);
        if w == 8 { self.c.op(0xa7); }
        self.c.if_(VOID).get(a);
        if left { self.k(w, bits); self.c.get(n) } else { self.c.get(n); self.k(w, 1); &mut self.c };
        self.o(w, 0x6b, 0x7d);
        self.o(w, 0x76, 0x88);
        if w == 8 { self.c.op(0xa7); }
        self.c.i32(1).op(0x71);
        self.set_flag(CF);
        self.c.get(a).get(r);
        self.o(w, 0x73, 0x85);
        self.top(w);
        self.set_flag(OF);
        self.flags = Flags::Result { w, r, of: Of::Kept };
        for f in [PF, ZF, SF] { if need >> f & 1 == 1 { self.flag(f); self.set_flag(f) } }
        self.c.end();
        self.flags = Flags::Kept;
    }

    fn multiply(&mut self, i: &Instruction, need: u8) {
        let (sign, w) = (i.mnemonic() == Mnemonic::Imul, Self::width(i, 0));
        let one = i.op_count() == 1;
        if w == 8 {
            let a = self.tmp(I64);
            let b;
            if one { let l = self.r(RAX); self.c.get(l).set(a); b = self.read_tmp(i, 0, 8) }
            else if i.op_count() == 2 { self.read(i, 0, 8); self.c.set(a); b = self.read_tmp(i, 1, 8) }
            else { self.read(i, 1, 8); self.c.set(a); b = self.read_tmp(i, 2, 8) }
            let lo = self.tmp(I64);
            self.c.get(a).get(b).op(0x7e).set(lo);
            let mut hi = 0;
            if one || need != 0 { hi = self.tmp(I64); self.c.get(a).get(b).opn(0x10, if sign { MULHS } else { MULHU }).set(hi); }
            if one { let l = self.w(RAX); self.c.get(lo).set(l); let l = self.w(RDX); self.c.get(hi).set(l); }
            else { let l = self.w(num(i.op0_register())); self.c.get(lo).set(l); }
            if need != 0 { self.c.get(hi); if sign { self.c.get(lo).i64(63).op(0x87) } else { self.c.i64(0) }.op(0x52); self.overflow() }
            return;
        }
        // The whole product fits in 64 bits
        let wide = |e: &mut Self, k: Option<u32>| {
            match k { None => e.get_low(RAX, w), Some(k) => e.read(i, k, w) }
            if sign { e.signed(w); e.c.op(0xac); } else { e.c.op(0xad); }
        };
        if one { wide(self, None); wide(self, Some(0)) } else if i.op_count() == 2 { wide(self, Some(0)); wide(self, Some(1)) } else { wide(self, Some(1)); wide(self, Some(2)) }
        let p = self.tmp(I64);
        self.c.op(0x7e).set(p);
        if !one { self.c.get(p).op(0xa7); self.set_reg(i.op0_register(), w) }
        else if w == 1 { self.c.get(p).op(0xa7); self.set_reg(Register::AX, 2) }
        else {
            self.c.get(p).op(0xa7);
            self.set_low(RAX, w);
            self.c.get(p).i64(w as i64 * 8).op(0x88).op(0xa7);
            self.set_low(RDX, w);
        }
        if need != 0 {
            self.c.get(p).get(p);
            if sign { self.c.op([0, 0xc2, 0xc3, 0, 0xc4][w as usize]); } else { self.c.i64((1i64 << (w * 8)) - 1).op(0x83); }
            self.c.op(0x52);
            self.overflow();
        }
    }
    /// CF and OF alike, from the stack; the others are anything.
    fn overflow(&mut self) {
        let l = self.w(32 + CF);
        self.c.tee(l);
        self.set_flag(OF);
        for f in [PF, ZF, SF] { self.c.i32(0); self.set_flag(f) }
        self.flags = Flags::Kept;
    }

    fn divide(&mut self, i: &Instruction) {
        let (sign, w) = (i.mnemonic() == Mnemonic::Idiv, Self::width(i, 0));
        let d = self.read_tmp(i, 0, w);
        let (div, rem) = if sign { (0x7f, 0x81) } else { (0x80, 0x82) };
        if w == 8 {
            let (a, h) = (self.r(RAX), self.r(RDX));
            // The high half says nothing the low one does not: nearly always
            if sign { self.c.get(h).get(a).i64(63).op(0x87).op(0x51); } else { self.c.get(h).op(0x50); }
            let (q, m) = (self.tmp(I64), self.tmp(I64));
            self.c.if_(VOID).get(a).get(d).op(div).set(q).get(a).get(d).op(rem).set(m).else_();
            self.c.get(S).get(a).mem(0x37, 0).get(S).get(h).mem(0x37, 16).get(S).get(d).mem(0x37, state::DF + 36);
            self.c.get(S).i32(if sign { help::IDIV } else { help::DIV }).i32(0).i32(0).opn(0x10, HELP).op(0x1a);
            self.c.get(S).mem(0x29, 0).set(q).get(S).mem(0x29, 16).set(m).end();
            let (a, h) = (self.w(RAX), self.w(RDX));
            self.c.get(q).set(a).get(m).set(h);
            return;
        }
        let n = self.tmp(I64);
        if w == 1 { self.get_low(RAX, 2); self.c.op(0xad); }
        else { self.get_low(RDX, w); self.c.op(0xad).i64(w as i64 * 8).op(0x86); self.get_low(RAX, w); self.c.op(0xad).op(0x84); }
        if sign { match w { 1 => { self.c.op(0xc3); } 2 => { self.c.op(0xc4); } _ => {} } }
        let dd = self.tmp(I64);
        self.c.set(n).get(d);
        if sign { self.signed(w); self.c.op(0xac); } else { self.c.op(0xad); }
        self.c.set(dd).get(n).get(dd).op(div).op(0xa7);
        if w == 1 {
            self.set_reg(Register::AL, 1);
            self.c.get(n).get(dd).op(rem).op(0xa7);
            self.set_reg(Register::AH, 1);
        } else {
            self.set_low(RAX, w);
            self.c.get(n).get(dd).op(rem).op(0xa7);
            self.set_low(RDX, w);
        }
    }

    /// bt, bts, btr, btc
    fn bit(&mut self, i: &Instruction, need: u8) {
        use Mnemonic::*;
        let (m, w) = (i.mnemonic(), Self::width(i, 0));
        if need != 0 { self.settle(need & !1) }
        let ty = Self::ty(w);
        let bits = w as i64 * 8;
        let mut p = self.place(i, 0);
        let b = self.read_tmp(i, 1, w);
        if let (Place::Mem(l, off), OpKind::Register) = (p, i.op1_kind()) {
            // The number may be of a bit far from the address
            self.c.get(l).get(b);
            if w == 2 { self.c.op(0xc1); }
            self.k(w, bits.trailing_zeros() as i64);
            self.o(w, 0x75, 0x87);
            if w == 8 { self.c.op(0xa7); }
            self.c.i32(w.trailing_zeros() as i32).op(0x74).op(0x6a);
            let t = self.tmp(I32);
            self.c.set(t);
            p = Place::Mem(t, off);
        }
        self.k(w, 1);
        self.c.get(b);
        self.k(w, bits - 1);
        self.o(w, 0x71, 0x83);
        self.o(w, 0x74, 0x86);
        let one = self.tmp(ty);
        self.c.set(one);
        let a = self.tmp(ty);
        match (p, i.has_lock_prefix()) {
            (Place::Mem(l, off), true) => {
                self.c.get(l).get(one);
                if m == Btr { self.k(w, -1); self.o(w, 0x73, 0x85); }
                self.rmw(match m { Bts => 0x33, Btr => 0x2c, _ => 0x3a }, w, off);
                self.c.set(a);
            }
            _ => {
                self.load(p, w);
                self.c.set(a);
                if m != Bt {
                    self.c.get(a).get(one);
                    if m == Btr { self.k(w, -1); self.o(w, 0x73, 0x85); }
                    match m { Bts => self.o(w, 0x72, 0x84), Btr => self.o(w, 0x71, 0x83), _ => self.o(w, 0x73, 0x85) };
                    self.store(p, w);
                }
            }
        }
        if need & 1 == 1 {
            self.c.get(a).get(one);
            self.o(w, 0x71, 0x83);
            self.k(w, 0);
            self.o(w, 0x47, 0x52);
            self.set_flag(CF);
        }
        if need != 0 { self.flags = Flags::Kept }
    }

    /// movs, stos, lods, cmps, scas, with and without rep.
    fn string(&mut self, i: &Instruction, need: u8) -> bool {
        use Mnemonic::*;
        let (what, w): (u8, u32) = match i.mnemonic() {
            Movsb => (0, 1), Movsw => (0, 2), Movsd => (0, 4), Movsq => (0, 8), Stosb => (1, 1), Stosw => (1, 2), Stosd => (1, 4), Stosq => (1, 8),
            Lodsb => (2, 1), Lodsw => (2, 2), Lodsd => (2, 4), Lodsq => (2, 8), Cmpsb => (3, 1), Cmpsw => (3, 2), Cmpsd => (3, 4), Cmpsq => (3, 8),
            Scasb => (4, 1), Scasw => (4, 2), Scasd => (4, 4), Scasq => (4, 8), _ => return false,
        };
        let rep = i.has_rep_prefix() || i.has_repe_prefix() || i.has_repne_prefix();
        // Backwards is for what nobody compiles any more, but for a copy up over itself
        if rep && what == 0 {
            let (n, back) = (self.tmp(I64), self.tmp(I64));
            let cx = self.r(RCX);
            self.r(RDI);
            self.r(RSI);
            self.c.get(cx).i64(w.trailing_zeros() as i64).op(0x86).set(n).get(n).i64(w as i64).op(0x7d).set(back);
            self.c.get(S).mem(0x28, state::DF).if_(VOID);
            self.bulk(n, Some(back), None);
            if !self.jit { self.get_low(RDI, 4); self.c.get(back).op(0xa7).op(0x6b).get(n).op(0xa7).opn(0x10, WROTE); }
            for r in [RSI, RDI] { let l = self.w(r); self.c.get(l).get(n).op(0x7d).set(l); }
            let cx = self.w(RCX);
            self.c.i64(0).set(cx).end();
        } else {
            self.c.get(S).mem(0x28, state::DF).if_(VOID).op(0x00).end();
        }
        let step = |e: &mut Self, n: usize| { let l = e.r(n); e.c.get(l).i64(w as i64).op(0x7c); let l = e.w(n); e.c.set(l); };
        let ty = Self::ty(w);
        if !rep {
            match what {
                0 => { self.get_low(RDI, 4); self.get_low(RSI, 4); self.load_op(w, 0); self.store_op(w, 0); step(self, RSI); step(self, RDI) }
                1 => { self.get_low(RDI, 4); self.get_low(RAX, w); self.store_op(w, 0); step(self, RDI) }
                2 => { self.get_low(RSI, 4); self.load_op(w, 0); self.set_low(RAX, w); step(self, RSI) }
                _ => {
                    let (a, b) = (self.tmp(ty), self.tmp(ty));
                    if what == 3 { self.get_low(RSI, 4); self.load_op(w, 0) } else { self.get_low(RAX, w) }
                    self.c.set(a);
                    self.get_low(RDI, 4);
                    self.load_op(w, 0);
                    self.c.set(b);
                    if what == 3 { step(self, RSI) }
                    step(self, RDI);
                    if need != 0 { self.flags = Flags::Sub { w, a, b } }
                }
            }
            return true;
        }
        let cx = self.r(RCX);
        if what < 2 {
            let n = self.tmp(I64);
            self.c.get(cx).i64(w.trailing_zeros() as i64).op(0x86).set(n);
            let step = |e: &mut Self| {
                e.get_low(RDI, 4);
                if what == 0 { e.get_low(RSI, 4); e.load_op(w, 0) } else { e.get_low(RAX, w) }
                e.store_op(w, 0);
                for r in if what == 0 { &[RSI, RDI][..] } else { &[RDI][..] } { let l = e.r(*r); e.c.get(l).i64(w as i64).op(0x7c); let l = e.w(*r); e.c.set(l); }
                e.c.get(n).i64(w as i64).op(0x7d).tee(n).op(0x50).op(0x45).opn(0x0d, 0);
            };
            self.r(RDI);
            if what == 0 {
                self.r(RSI);
                // Over itself, just behind: it repeats, which a copy at once would not
                self.get_low(RDI, 4); self.get_low(RSI, 4);
                self.c.op(0x6b).get(n).op(0xa7).op(0x49);
            } else if w == 1 { self.c.i32(0); } else { let l = self.r(RAX); self.c.get(l).i64(0).op(0x52); }
            self.c.if_(VOID).get(n).op(0x50).op(0x45).if_(VOID).op(0x03).op(VOID);
            step(self);
            self.c.end().end().else_();
            if what == 0 { self.bulk(n, None, None); } else { let of = self.tmp(I32); self.get_low(RAX, 1); self.c.set(of); self.bulk(n, None, Some(of)); }
            if !self.jit { self.get_low(RDI, 4); self.c.get(n).op(0xa7).opn(0x10, WROTE); }
            for r in if what == 0 { &[RSI, RDI][..] } else { &[RDI][..] } { let l = self.w(*r); self.c.get(l).get(n).op(0x7c).set(l); }
            self.c.end();
            let cx = self.w(RCX);
            self.c.i64(0).set(cx);
            return true;
        }
        if what == 2 { return false }
        let (a, b) = (self.tmp(ty), self.tmp(ty));
        if what == 4 { self.get_low(RAX, w) } else { self.k(w, 0) }
        self.c.set(a).get(a).set(b);
        self.r(RDI);
        if what == 3 { self.r(RSI); }
        self.c.op(0x02).op(VOID).op(0x03).op(VOID).get(cx).op(0x50).opn(0x0d, 1);
        if what == 3 { self.get_low(RSI, 4); self.load_op(w, 0); self.c.set(a); }
        self.get_low(RDI, 4);
        self.load_op(w, 0);
        self.c.set(b);
        if what == 3 { step(self, RSI) }
        step(self, RDI);
        let cx = self.w(RCX);
        self.c.get(cx).i64(1).op(0x7d).set(cx).get(a).get(b);
        if i.has_repne_prefix() { self.o(w, 0x47, 0x52) } else { self.o(w, 0x46, 0x51) }.opn(0x0d, 0).end().end();
        if need != 0 { self.flags = Flags::Sub { w, a, b } }
        true
    }

    fn compare_exchange(&mut self, i: &Instruction, need: u8) {
        let w = Self::width(i, 0);
        let ty = Self::ty(w);
        let p = self.place(i, 0);
        let (want, had) = (self.tmp(ty), self.tmp(ty));
        self.get_low(RAX, w);
        self.c.set(want);
        match p {
            Place::Mem(l, off) => { self.c.get(l).get(want); self.read(i, 1, w); self.rmw(0x48, w, off); self.c.set(had); }
            Place::Reg(r) => {
                self.get_reg(r, w);
                self.c.set(had);
                self.r(num(r));
                self.c.get(want).get(had);
                self.o(w, 0x46, 0x51).if_(VOID);
                self.read(i, 1, w);
                self.set_reg(r, w);
                self.c.end();
            }
        }
        self.r(RAX);
        self.c.get(want).get(had);
        self.o(w, 0x47, 0x52).if_(VOID).get(had);
        self.set_low(RAX, w);
        self.c.end();
        if need != 0 { self.flags = Flags::Sub { w, a: want, b: had } }
    }

    fn call_help(&mut self, what: i32, i: Option<&Instruction>, x: i32) {
        self.c.get(S).i32(what);
        match i { Some(i) if i.op_count() > 0 && (0..i.op_count()).any(|k| i.op_kind(k) == OpKind::Memory) => { let off = self.address(i); if off != 0 { self.c.i32(off as i32).op(0x6a); } } _ => { self.c.i32(0); } }
        self.c.i32(x).opn(0x10, HELP);
    }
    fn give(&mut self, n: usize) { let l = self.r(n); self.c.get(S).get(l).mem(0x37, n as u32 * 8); }
    fn take(&mut self, n: usize) { let l = self.w(n); self.c.get(S).mem(0x29, n as u32 * 8).set(l); }

    /// One instruction; `need` is which flags are wanted after it. Whether it is known here.
    fn instruction(&mut self, i: &Instruction, need: u8) -> bool {
        use Mnemonic::*;
        let m = i.mnemonic();
        match m {
            Nop | Endbr64 | Pause | Prefetcht0 | Prefetcht1 | Prefetcht2 | Prefetchnta | Prefetchw | Clflush | Wait | Lfence | Rdsspq | Fnop | Emms => {}
            Sfence | Mfence => { self.c.0.extend([0xfe, 0x03, 0x00]); }
            Mov | Movnti => {
                let w = Self::width(i, 0);
                match (i.op0_kind(), i.op1_kind()) {
                    (OpKind::Register, _) => {
                        if !i.op0_register().is_gpr() || (i.op1_kind() == OpKind::Register && !i.op1_register().is_gpr()) { return false }
                        // An object's address in code: the collector may move the one and mend the other
                        if self.jit && i.op1_kind() == OpKind::Immediate64 { self.c.i32(i.next_ip32().wrapping_sub(8) as i32).mem(0x29, 0); } else { self.read(i, 1, w) }
                        self.set_reg(i.op0_register(), w);
                    }
                    (_, k) => {
                        if k == OpKind::Register && !i.op1_register().is_gpr() { return false }
                        let off = self.address(i);
                        let at = self.tmp(I32);
                        let stack = i.memory_base() == Register::RSP || i.memory_base() == Register::RBP;
                        if w >= 4 && !stack { self.c.tee(at); }
                        self.read(i, 1, w);
                        self.store_op(w, off);
                        if w >= 4 && !stack { self.wrote(at, off, w as i32) }
                    }
                }
            }
            Movzx => { let w = Self::width(i, 0); self.read(i, 1, Self::width(i, 1)); if w == 8 { self.c.op(0xad); } self.set_reg(i.op0_register(), w) }
            Movsx | Movsxd => {
                let (w, from) = (Self::width(i, 0), Self::width(i, 1));
                self.read(i, 1, from);
                self.signed(from);
                if w == 8 { self.c.op(0xac); }
                self.set_reg(i.op0_register(), w);
            }
            Lea => {
                let w = Self::width(i, 0);
                if w < 8 {
                    let off = self.address(i);
                    if off != 0 { self.c.i32(off as i32).op(0x6a); }
                    self.set_reg(i.op0_register(), w);
                    return true;
                }
                let mut any = false;
                if i.memory_base() != Register::None && !i.is_ip_rel_memory_operand() { let l = self.r(num(i.memory_base())); self.c.get(l); any = true }
                if i.memory_index() != Register::None {
                    let l = self.r(num(i.memory_index()));
                    self.c.get(l);
                    let s = i.memory_index_scale().trailing_zeros();
                    if s > 0 { self.c.i64(s as i64).op(0x86); }
                    if any { self.c.op(0x7c); }
                    any = true;
                }
                let d = i.memory_displacement64() as i64;
                if d != 0 || !any { self.c.i64(d); if any { self.c.op(0x7c); } }
                self.set_reg(i.op0_register(), 8);
            }
            Add | Or | And | Sub | Xor | Cmp | Test | Adc | Sbb => self.arithmetic(i, need),
            Inc | Dec => {
                let w = Self::width(i, 0);
                if need & 1 == 1 { self.settle(1) }
                let p = self.place(i, 0);
                let ty = Self::ty(w);
                let r = self.tmp(ty);
                if let (Place::Mem(l, off), true) = (p, i.has_lock_prefix()) {
                    self.c.get(l);
                    self.k(w, 1);
                    self.rmw(if m == Inc { 0x1e } else { 0x25 }, w, off);
                } else { self.load(p, w) }
                self.k(w, 1);
                if m == Inc { self.o(w, 0x6a, 0x7c) } else { self.o(w, 0x6b, 0x7d) };
                self.mask(w);
                self.c.set(r);
                if !i.has_lock_prefix() { self.c.get(r); self.store(p, w) }
                if need != 0 { self.flags = Flags::Result { w, r, of: if m == Inc { Of::Inc } else { Of::Dec } } }
            }
            Neg => {
                let w = Self::width(i, 0);
                let ty = Self::ty(w);
                let p = self.place(i, 0);
                let (a, b) = (self.tmp(ty), self.tmp(ty));
                self.k(w, 0);
                self.c.set(a);
                self.load(p, w);
                self.c.set(b);
                self.result(w, a, b);
                self.store(p, w);
                if need != 0 { self.flags = Flags::Sub { w, a, b } }
            }
            Not => { let w = Self::width(i, 0); let p = self.place(i, 0); self.load(p, w); self.k(w, -1); self.o(w, 0x73, 0x85); self.store(p, w) }
            Shl | Sal | Shr | Sar | Rol | Ror => return self.shift(i, need),
            Shld | Shrd if Self::width(i, 0) >= 4 => self.double_shift(i, need),
            Rcr | Rcl => {
                let w = Self::width(i, 0);
                if i.op1_kind() == OpKind::Register || i.immediate(1) != 1 || w < 4 { return false }
                self.settle(need | 1);
                let p = self.place(i, 0);
                self.load(p, w);
                let ty = Self::ty(w);
                let a = self.tmp(ty);
                let c = self.r(32 + CF);
                self.c.set(a).get(a);
                self.k(w, 1);
                if m == Rcr { self.o(w, 0x76, 0x88) } else { self.o(w, 0x74, 0x86) };
                self.c.get(c);
                if w == 8 { self.c.op(0xad); }
                if m == Rcr { self.k(w, w as i64 * 8 - 1); self.o(w, 0x74, 0x86); }
                let r = self.tmp(ty);
                self.o(w, 0x72, 0x84).tee(r);
                self.store(p, w);
                self.c.get(a);
                if m == Rcr { if w == 8 { self.c.op(0xa7); } self.c.i32(1).op(0x71); } else { self.top(w) }
                self.set_flag(CF);
                if need >> OF & 1 == 1 {
                    // The top bit as it became, against the one that was next to it
                    self.c.get(r);
                    self.top(w);
                    if m == Rcr { self.c.get(r); self.k(w, 1); self.o(w, 0x74, 0x86); self.top(w) } else { let c = self.r(32 + CF); self.c.get(c); }
                    self.c.op(0x73);
                    self.set_flag(OF);
                }
            }
            Mul | Imul => self.multiply(i, need),
            Div | Idiv => self.divide(i),
            Cbw => { self.get_low(RAX, 1); self.c.op(0xc0); self.set_low(RAX, 2) }
            Cwde => { self.get_low(RAX, 2); self.c.op(0xc1); self.set_low(RAX, 4) }
            Cdqe => { let l = self.r(RAX); self.c.get(l).op(0xc4); let l = self.w(RAX); self.c.set(l); }
            Cwd => { self.get_low(RAX, 2); self.c.op(0xc1).i32(31).op(0x75); self.set_low(RDX, 2) }
            Cdq => { self.get_low(RAX, 4); self.c.i32(31).op(0x75); self.set_low(RDX, 4) }
            Cqo => { let l = self.r(RAX); self.c.get(l).i64(63).op(0x87); let l = self.w(RDX); self.c.set(l); }
            Push => { let w = Self::width(i, 0); if i.op0_kind() == OpKind::Register && !i.op0_register().is_gpr64() { return false } if i.op0_kind() == OpKind::Memory && w != 8 { return false } self.push_value(|e| if i.op0_kind() == OpKind::Register || i.op0_kind() == OpKind::Memory { e.read(i, 0, 8) } else { e.c.i64(i.immediate(0) as i64); }) }
            Pop => {
                if i.op0_kind() == OpKind::Register { if !i.op0_register().is_gpr64() { return false } self.pop_value(); self.set_reg(i.op0_register(), 8) }
                else { self.pop_value(); let v = self.tmp(I64); self.c.set(v); let off = self.address(i); self.c.get(v); self.store_op(8, off) }
            }
            Leave => {
                let bp = self.r(RBP);
                let sp = self.w(RSP);
                self.c.get(bp).set(sp);
                self.pop_value();
                let bp = self.w(RBP);
                self.c.set(bp);
            }
            Xchg => {
                let w = Self::width(i, 0);
                if let (OpKind::Register, OpKind::Register) = (i.op0_kind(), i.op1_kind()) {
                    let (a, b) = (self.read_tmp(i, 0, w), self.read_tmp(i, 1, w));
                    self.c.get(b);
                    self.set_reg(i.op0_register(), w);
                    self.c.get(a);
                    self.set_reg(i.op1_register(), w);
                } else {
                    let r = if i.op0_kind() == OpKind::Register { i.op0_register() } else { i.op1_register() };
                    let off = self.address(i);
                    self.get_reg(r, w);
                    self.rmw(0x41, w, off);
                    self.set_reg(r, w);
                }
            }
            Xadd => {
                let w = Self::width(i, 0);
                let ty = Self::ty(w);
                let p = self.place(i, 0);
                let b = self.read_tmp(i, 1, w);
                let (a, r) = (self.tmp(ty), self.tmp(ty));
                if let Place::Mem(l, off) = p { self.c.get(l).get(b); self.rmw(0x1e, w, off) } else { self.load(p, w) }
                self.c.set(a).get(a).get(b);
                self.o(w, 0x6a, 0x7c);
                self.mask(w);
                self.c.set(r).get(a);
                self.set_reg(i.op1_register(), w);
                if let Place::Reg(_) = p { self.c.get(r); self.store(p, w) }
                if need != 0 { self.flags = Flags::Add { w, a, b, r } }
            }
            Cmpxchg => self.compare_exchange(i, need),
            Cmpxchg16b => {
                for r in [RAX, RBX, RCX, RDX] { self.give(r) }
                self.call_help(help::CMPXCHG16B, Some(i), 0);
                if need != 0 { self.settle(need & !(1 << ZF)); self.set_flag(ZF); self.flags = Flags::Kept } else { self.c.op(0x1a); }
                self.take(RAX);
                self.take(RDX);
            }
            Bswap => {
                let r = i.op0_register();
                if r.is_gpr64() {
                    let (l, t) = (self.r(num(r)), self.tmp(I64));
                    self.c.get(l).set(t);
                    for (s, m) in [(8, 0x00ff00ff00ff00ffu64 as i64), (16, 0x0000ffff0000ffff)] { self.c.get(t).i64(s).op(0x88).i64(m).op(0x83).get(t).i64(m).op(0x83).i64(s).op(0x86).op(0x84).set(t); }
                    let l = self.w(num(r));
                    self.c.get(t).i64(32).op(0x89).set(l);
                } else {
                    self.get_reg(r, 4);
                    let t = self.tmp(I32);
                    self.c.set(t).get(t).i32(8).op(0x77).i32(0x00ff00ff).op(0x71).get(t).i32(8).op(0x78).i32(0xff00ff00u32 as i32).op(0x71).op(0x72);
                    self.set_reg(r, 4);
                }
            }
            Bsf | Bsr | Tzcnt | Lzcnt | Popcnt => {
                let w = Self::width(i, 0);
                let a = self.read_tmp(i, 1, w);
                let r = i.op0_register();
                if m == Popcnt { self.c.get(a); self.o(w, 0x69, 0x7b); self.set_reg(r, w); if need != 0 { self.flags = Flags::Logic { w, r: a } } return true }
                if m == Lzcnt { return false }
                self.r(num(r));
                self.c.get(a);
                self.k(w, 0);
                self.o(w, 0x47, 0x52).if_(VOID);
                if m == Bsr { self.k(w, if w == 8 { 63 } else { 31 }); }
                self.c.get(a);
                if m == Bsr { self.o(w, 0x67, 0x79); self.o(w, 0x6b, 0x7d); } else { self.o(w, 0x68, 0x7a); }
                self.set_reg(r, w);
                if w == 4 { self.c.else_(); self.get_reg(r, 4); self.set_reg(r, 4) }
                self.c.end();
                if need != 0 { self.flags = Flags::Logic { w, r: a } }
            }
            Bt | Bts | Btr | Btc => self.bit(i, need),
            Seta | Setae | Setb | Setbe | Sete | Setne | Setg | Setge | Setl | Setle | Seto | Setno | Setp | Setnp | Sets | Setns => {
                let p = self.place(i, 0);
                self.holds(i.condition_code());
                self.store(p, 1);
            }
            Cmova | Cmovae | Cmovb | Cmovbe | Cmove | Cmovne | Cmovg | Cmovge | Cmovl | Cmovle | Cmovo | Cmovno | Cmovp | Cmovnp | Cmovs | Cmovns => {
                let w = Self::width(i, 0);
                self.read(i, 1, w);
                self.read(i, 0, w);
                self.holds(i.condition_code());
                self.c.op(0x1b);
                self.set_reg(i.op0_register(), w);
            }
            Cld | Std => { self.c.get(S).i32((m == Std) as i32).mem(0x36, state::DF); }
            Clc | Stc | Cmc => {
                self.settle(need & !1);
                if m == Cmc { self.flag(CF); self.c.op(0x45); } else { self.c.i32((m == Stc) as i32); }
                self.set_flag(CF);
                self.flags = Flags::Kept;
            }
            Pushfq => self.push_value(|e| {
                e.settle(0x1f);
                e.c.i32(0x202);
                for (f, s) in [(CF, 0), (PF, 2), (ZF, 6), (SF, 7), (OF, 11)] { e.flag(f); e.c.i32(s).op(0x74).op(0x72); }
                e.c.get(S).mem(0x28, state::ODD).op(0x72);
                e.c.op(0xad);
            }),
            Popfq | Sahf => {
                if m == Sahf { self.settle(need & 1 << OF); self.get_reg(Register::AH, 1) } else { self.pop_value(); self.c.op(0xa7); }
                let t = self.tmp(I32);
                self.c.set(t);
                if m != Sahf { self.c.get(S).get(t).i32(0x240000).op(0x71).mem(0x36, state::ODD); }
                for (f, s) in [(CF, 0), (PF, 2), (ZF, 6), (SF, 7), (OF, 11)] { if f == OF && m == Sahf { continue } self.c.get(t).i32(s).op(0x76).i32(1).op(0x71); self.set_flag(f) }
                self.flags = Flags::Kept;
            }
            Movsb | Movsw | Movsq | Stosb | Stosw | Stosd | Stosq | Lodsb | Lodsw | Lodsd | Lodsq | Cmpsb | Cmpsw | Cmpsq | Scasb | Scasw | Scasd | Scasq => return self.string(i, need),
            Movsd | Cmpsd if i.op0_kind() != OpKind::Register && i.op1_kind() != OpKind::Register => return self.string(i, need),
            Cpuid => { self.give(RAX); self.give(RCX); self.call_help(help::CPUID, None, 0); self.c.op(0x1a); for r in [RAX, RBX, RCX, RDX] { self.take(r) } }
            Rdtsc | Rdtscp => { self.call_help(help::RDTSC, None, 0); self.c.op(0x1a); self.take(RAX); self.take(RDX); if m == Rdtscp { let l = self.w(RCX); self.c.i64(0).set(l); } }
            Xgetbv => { self.call_help(help::XGETBV, None, 0); self.c.op(0x1a); self.take(RAX); self.take(RDX) }
            Ldmxcsr => { self.c.get(S); self.read(i, 0, 4); self.c.mem(0x36, state::MXCSR); }
            Stmxcsr => { let off = self.address(i); self.c.get(S).mem(0x28, state::MXCSR); self.store_op(4, off) }
            Fxsave | Fxsave64 | Fxrstor | Fxrstor64 => {
                let save = matches!(m, Fxsave | Fxsave64);
                if save { for x in 0..16 { let l = self.r(16 + x); self.c.get(S).get(l).simd_mem(0x0b, state::XMM + x as u32 * 16); } }
                self.call_help(if save { help::FXSAVE } else { help::FXRSTOR }, Some(i), 0);
                self.c.op(0x1a);
                if !save { for x in 0..16 { let l = self.w(16 + x); self.c.get(S).simd_mem(0, state::XMM + x as u32 * 16).set(l); } }
            }
            _ if is_x87(i) => {
                let mut b = [0u8; 15];
                let n = self.mem.read(i.ip32(), &mut b);
                let Some(k) = b[..n].iter().position(|b| (0xd8..=0xdf).contains(b)) else { return m == Wait };
                let x = (b[k] as i32) << 8 | b[k + 1] as i32;
                let compares = matches!(m, Fcomi | Fcomip | Fucomi | Fucomip);
                let asks = matches!(m, Fcmovb | Fcmovbe | Fcmove | Fcmovne | Fcmovnb | Fcmovnbe | Fcmovu | Fcmovnu);
                if asks { return false }
                if compares && need != 0 { self.settle(0) }
                self.call_help(help::X87, Some(i), x);
                if m == Fnstsw && i.op0_kind() == OpKind::Register { self.set_reg(Register::AX, 2) }
                else if compares {
                    let t = self.tmp(I32);
                    self.c.set(t);
                    for f in [CF, PF, ZF] { self.c.get(t).i32(f as i32).op(0x76).i32(1).op(0x71); self.set_flag(f) }
                    for f in [SF, OF] { self.c.i32(0); self.set_flag(f) }
                    self.flags = Flags::Kept;
                } else { self.c.op(0x1a); }
            }
            _ => return self.vector(i, need),
        }
        true
    }

    // ---- xmm ----

    fn x(&mut self, r: Register) -> u32 { self.r(16 + r.number()) }
    fn set_x(&mut self, r: Register) {
        if r.is_mm() { let t = self.tmp(V128); self.c.set(t).get(S).get(t).simd_mem(0x5b, state::MM + r.number() as u32 * 8).0.push(0); return }
        let l = self.w(16 + r.number());
        self.c.set(l);
    }
    /// All of an operand's 128 bits; MMX's 64 with zeros above, where what is done to lanes does no harm.
    fn whole(&mut self, i: &Instruction, k: u32) {
        if i.op_kind(k) == OpKind::Register && i.op_register(k).is_mm() { self.c.get(S).simd_mem(0x5d, state::MM + i.op_register(k).number() as u32 * 8); }
        else if i.op_kind(k) != OpKind::Register && is_mmx(i) {
            let off = self.address(i);
            let half = matches!(i.mnemonic(), Mnemonic::Movd | Mnemonic::Punpcklbw | Mnemonic::Punpcklwd | Mnemonic::Punpckldq);
            self.on(&[], V128, |c| { c.simd_mem(if half { 0x5c } else { 0x5d }, off); });
        }
        else if i.op_kind(k) == OpKind::Register { let l = self.x(i.op_register(k)); self.c.get(l); } else { let off = self.address(i); self.on(&[], V128, |c| { c.simd_mem(0, off); }); }
    }
    /// The lowest number of an operand, as a float.
    fn lowest(&mut self, i: &Instruction, k: u32, w: u32) {
        if i.op_kind(k) == OpKind::Register { let l = self.x(i.op_register(k)); self.c.get(l).lane(if w == 8 { 0x21 } else { 0x1f }, 0); }
        else { let off = self.address(i); self.on(&[], if w == 8 { F64 } else { F32 }, |c| { c.mem(if w == 8 { 0x2b } else { 0x2a }, off); }); }
    }
    /// A float from the stack into the lowest place, and the rest as it was.
    fn set_lowest(&mut self, r: Register, w: u32) {
        let t = self.tmp(if w == 8 { F64 } else { F32 });
        let l = self.x(r);
        self.c.set(t).get(l).get(t).lane(if w == 8 { 0x22 } else { 0x20 }, 0);
        self.set_x(r);
    }
    /// A float on the stack to a whole number, already rounded: out of range is the least one.
    fn to_int(&mut self, from: u32, to: u32) {
        let t = self.tmp(if from == 8 { F64 } else { F32 });
        self.c.set(t).get(t);
        let most = if to == 8 { 9223372036854775808.0f64 } else { 2147483648.0 };
        let (ge, lt) = if from == 8 { self.c.f64(-most); (0x66, 0x63) } else { self.c.f32(-most as f32); (0x60, 0x5d) };
        self.c.op(ge).get(t);
        if from == 8 { self.c.f64(most); } else { self.c.f32(most as f32); }
        self.c.op(lt).op(0x71).if_(Self::ty(to)).get(t).fc(match (from, to) { (4, 4) => 0, (8, 4) => 2, (4, _) => 4, _ => 6 }).else_();
        if to == 8 { self.c.i64(i64::MIN); } else { self.c.i32(i32::MIN); }
        self.c.end();
    }
    /// Shift each lane, by a number that may be more than there are bits.
    fn lanes_shift(&mut self, i: &Instruction, op: u32, bits: i64, sign: bool) {
        let r = i.op0_register();
        if i.op1_kind() == OpKind::Immediate8 {
            let n = i.immediate(1) as i64;
            if n >= bits && !sign { self.c.v128(0); } else { self.whole(i, 0); self.c.i32(n.min(bits - 1) as i32).simd(op); }
            return self.set_x(r);
        }
        self.whole(i, 1);
        let n = self.tmp(I64);
        self.c.lane(0x1d, 0).set(n);
        self.whole(i, 0);
        if sign { self.c.get(n).i64(bits - 1).get(n).i64(bits).op(0x54).op(0x1b).op(0xa7).simd(op); }
        else { self.c.get(n).op(0xa7).simd(op).v128(0).get(n).i64(bits).op(0x54).op(0x1b); }
        self.set_x(r);
    }

    /// What MMX does otherwise than SSE with only half as much; the rest is SSE's.
    fn mmx(&mut self, i: &Instruction) -> bool {
        use Mnemonic::*;
        let (m, r0) = (i.mnemonic(), i.op0_register());
        let size = match m { Punpckhbw => 1, Punpckhwd => 2, Punpckhdq => 4, _ => 0 };
        match m {
            Movq | Movd | Movntq if i.op0_kind() == OpKind::Memory => { let off = self.address(i); self.whole(i, 1); self.on(&[V128], VOID, |c| c.simd_mem(if m == Movd { 0x5a } else { 0x5b }, off).0.push(0)); }
            Movq | Movd if i.op1_kind() == OpKind::Register && !i.op1_register().is_mm() => { let w = if m == Movq { 8 } else { 4 }; self.c.v128(0); self.read(i, 1, w); self.c.lane(if w == 8 { 0x1e } else { 0x1c }, 0); self.set_x(r0) }
            Movq | Movd if !r0.is_mm() => { let w = if m == Movq { 8 } else { 4 }; self.whole(i, 1); self.c.lane(if w == 8 { 0x1d } else { 0x1b }, 0); self.set_reg(r0, w) }
            Movq | Movd | Movq2dq | Movdq2q => { self.whole(i, 1); self.set_x(r0) }
            Packsswb | Packuswb | Packssdw => {
                self.whole(i, 0);
                self.whole(i, 1);
                let t = self.tmp(V128);
                self.c.shuffle([0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23]).set(t).get(t).get(t).simd(match m { Packsswb => 0x65, Packuswb => 0x66, _ => 0x85 });
                self.set_x(r0);
            }
            _ if size != 0 => {
                let mut s = [0u8; 16];
                for k in 0..8 { let e = k / size; s[k] = (e / 2 * size + k % size + 4 + e % 2 * 16) as u8 }
                self.whole(i, 0);
                self.whole(i, 1);
                self.c.shuffle(s);
                self.set_x(r0);
            }
            Pshufw => {
                let n = i.immediate(2) as usize;
                let mut s = [0u8; 16];
                for k in 0..8 { s[k] = ((n >> (k / 2 * 2) & 3) * 2 + k % 2) as u8 }
                self.whole(i, 1);
                self.c.v128(0).shuffle(s);
                self.set_x(r0);
            }
            _ => return false,
        }
        true
    }

    fn vector(&mut self, i: &Instruction, need: u8) -> bool {
        use Mnemonic::*;
        let m = i.mnemonic();
        let r0 = i.op0_register();
        if (0..i.op_count()).any(|k| i.op_kind(k) == OpKind::Register && (i.op_register(k).is_ymm() || i.op_register(k).is_zmm())) { return false }
        if is_mmx(i) && self.mmx(i) { return true }
        // Two operands, one instruction
        let plain = match m {
            Addps => 0xe4, Subps => 0xe5, Mulps => 0xe6, Divps => 0xe7, Addpd => 0xf0, Subpd => 0xf1, Mulpd => 0xf2, Divpd => 0xf3,
            Andps | Andpd | Pand => 0x4e, Orps | Orpd | Por => 0x50, Xorps | Xorpd | Pxor => 0x51,
            Paddb => 0x6e, Paddw => 0x8e, Paddd => 0xae, Paddq => 0xce, Psubb => 0x71, Psubw => 0x91, Psubd => 0xb1, Psubq => 0xd1,
            Paddsb => 0x6f, Paddusb => 0x70, Psubsb => 0x72, Psubusb => 0x73, Paddsw => 0x8f, Paddusw => 0x90, Psubsw => 0x92, Psubusw => 0x93,
            Pmullw => 0x95, Pmaddwd => 0xba, Pminub => 0x77, Pmaxub => 0x79, Pminsw => 0x96, Pmaxsw => 0x98, Pavgb => 0x7b, Pavgw => 0x9b,
            Pcmpeqb => 0x23, Pcmpeqw => 0x2d, Pcmpeqd => 0x37, Pcmpgtb => 0x27, Pcmpgtw => 0x31, Pcmpgtd => 0x3b,
            Packsswb => 0x65, Packuswb => 0x66, Packssdw => 0x85, Packusdw => 0x86, Pmulld => 0xb5, Pminsd => 0xb6, Pmaxsd => 0xb8, Pminud => 0xb7, Pmaxud => 0xb9,
            _ => 0,
        };
        if plain != 0 {
            let same = i.op1_kind() == OpKind::Register && i.op1_register() == r0;
            if same && matches!(m, Pxor | Xorps | Xorpd) { self.c.v128(0); }
            else if same && matches!(m, Pcmpeqb | Pcmpeqw | Pcmpeqd) { self.c.v128(u128::MAX); }
            else { self.whole(i, 0); self.whole(i, 1); self.c.simd(plain); }
            self.set_x(r0);
            return true;
        }
        let interleave = |size: usize, high: bool| { let mut s = [0u8; 16]; for k in 0..16 { let e = k / size; s[k] = ((e / 2) * size + k % size + if high { 8 } else { 0 } + if e % 2 == 1 { 16 } else { 0 }) as u8 } s };
        let two = match m {
            Punpcklbw => Some(interleave(1, false)), Punpckhbw => Some(interleave(1, true)), Punpcklwd => Some(interleave(2, false)), Punpckhwd => Some(interleave(2, true)),
            Punpckldq | Unpcklps => Some(interleave(4, false)), Punpckhdq | Unpckhps => Some(interleave(4, true)), Punpcklqdq | Unpcklpd => Some(interleave(8, false)), Punpckhqdq | Unpckhpd => Some(interleave(8, true)),
            Shufps => { let n = i.immediate(2) as usize; let mut s = [0u8; 16]; for k in 0..16 { let e = k / 4; s[k] = ((n >> (e * 2) & 3) * 4 + k % 4 + if e > 1 { 16 } else { 0 }) as u8 } Some(s) }
            Shufpd => { let n = i.immediate(2) as usize; let mut s = [0u8; 16]; for k in 0..16 { let e = k / 8; s[k] = ((n >> e & 1) * 8 + k % 8 + e * 16) as u8 } Some(s) }
            _ => None,
        };
        if let Some(s) = two { self.whole(i, 0); self.whole(i, 1); self.c.shuffle(s); self.set_x(r0); return true }
        let one = match m {
            Pshufd => { let n = i.immediate(2) as usize; let mut s = [0u8; 16]; for k in 0..16 { s[k] = ((n >> (k / 4 * 2) & 3) * 4 + k % 4) as u8 } Some(s) }
            Pshuflw | Pshufhw => { let (n, h) = (i.immediate(2) as usize, if m == Pshufhw { 8 } else { 0 }); let mut s = [0u8; 16]; for k in 0..16 { s[k] = k as u8 } for k in 0..8 { s[k + h] = ((n >> (k / 2 * 2) & 3) * 2 + k % 2 + h) as u8 } Some(s) }
            _ => None,
        };
        if let Some(s) = one { self.whole(i, 1); let t = self.tmp(V128); self.c.set(t).get(t).get(t).shuffle(s); self.set_x(r0); return true }
        let scalar = match m { Addsd | Subsd | Mulsd | Divsd | Minsd | Maxsd | Sqrtsd => 8, Addss | Subss | Mulss | Divss | Minss | Maxss | Sqrtss => 4, _ => 0 };
        if scalar != 0 {
            let w = scalar;
            let d = |a: u8| if w == 8 { a + 14 } else { a };
            match m {
                Sqrtsd | Sqrtss => { self.lowest(i, 1, w); self.c.op(d(0x91)); }
                Minsd | Minss | Maxsd | Maxss => {
                    // The second, unless the first is really less: WebAssembly's own differ for -0 and nan
                    let ty = if w == 8 { F64 } else { F32 };
                    let (a, b) = (self.tmp(ty), self.tmp(ty));
                    self.lowest(i, 0, w);
                    self.c.set(a);
                    self.lowest(i, 1, w);
                    let less = matches!(m, Minsd | Minss);
                    self.c.set(b).get(a).get(b).get(a).get(b).op(match (w, less) { (8, true) => 0x63, (8, _) => 0x64, (_, true) => 0x5d, _ => 0x5e }).op(0x1b);
                }
                _ => {
                    self.lowest(i, 0, w);
                    self.lowest(i, 1, w);
                    self.c.op(d(match m { Addsd | Addss => 0x92, Subsd | Subss => 0x93, Mulsd | Mulss => 0x94, _ => 0x95 }));
                }
            }
            self.set_lowest(r0, w);
            return true;
        }
        match m {
            Movaps | Movapd | Movups | Movupd | Movdqa | Movdqu | Lddqu | Movntdq | Movntps | Movntpd | Movntdqa => {
                if i.op0_kind() == OpKind::Memory {
                    let off = self.address(i);
                    let at = self.tmp(I32);
                    self.c.tee(at);
                    self.whole(i, 1);
                    self.on(&[V128], VOID, |c| { c.simd_mem(0x0b, off); });
                    self.wrote(at, off, 16);
                } else { self.whole(i, 1); self.set_x(r0) }
            }
            Movss | Movsd => {
                let w = if m == Movsd { 8 } else { 4 };
                match (i.op0_kind(), i.op1_kind()) {
                    (OpKind::Memory, _) => { let off = self.address(i); let l = self.x(i.op1_register()); self.c.get(l); self.on(&[V128], VOID, |c| c.simd_mem(if w == 8 { 0x5b } else { 0x5a }, off).0.push(0)); }
                    (_, OpKind::Memory) => { let off = self.address(i); self.on(&[], V128, |c| { c.simd_mem(if w == 8 { 0x5d } else { 0x5c }, off); }); self.set_x(r0) }
                    _ => { self.lowest(i, 1, w); self.set_lowest(r0, w) }
                }
            }
            Movd | Movq => {
                let w = if m == Movq { 8 } else { 4 };
                match (i.op0_kind(), i.op1_kind()) {
                    (OpKind::Memory, _) => { let off = self.address(i); let l = self.x(i.op1_register()); self.c.get(l); self.on(&[V128], VOID, |c| c.simd_mem(if w == 8 { 0x5b } else { 0x5a }, off).0.push(0)); }
                    (OpKind::Register, OpKind::Memory) if r0.is_xmm() => { let off = self.address(i); self.on(&[], V128, |c| { c.simd_mem(if w == 8 { 0x5d } else { 0x5c }, off); }); self.set_x(r0) }
                    _ if r0.is_xmm() && i.op1_register().is_xmm() => { let l = self.x(i.op1_register()); self.c.v128(0).get(l).lane(0x1d, 0).lane(0x1e, 0); self.set_x(r0) }
                    _ if r0.is_xmm() => { self.c.v128(0); self.read(i, 1, w); self.c.lane(if w == 8 { 0x1e } else { 0x1c }, 0); self.set_x(r0) }
                    _ => { let l = self.x(i.op1_register()); self.c.get(l).lane(if w == 8 { 0x1d } else { 0x1b }, 0); self.set_reg(r0, w) }
                }
            }
            Movhps | Movhpd | Movlps | Movlpd => {
                let lane = matches!(m, Movhps | Movhpd) as u8;
                let off = self.address(i);
                let x = if i.op0_kind() == OpKind::Memory { i.op1_register() } else { r0 };
                let l = self.x(x);
                self.c.get(l);
                let out = i.op0_kind() == OpKind::Memory;
                self.on(&[V128], if out { VOID } else { V128 }, |c| c.simd_mem(if out { 0x5b } else { 0x57 }, off).0.push(lane));
                if i.op0_kind() != OpKind::Memory { self.set_x(r0) }
            }
            Movhlps | Movlhps => { self.whole(i, 0); self.whole(i, 1); self.c.shuffle(if m == Movhlps { [24, 25, 26, 27, 28, 29, 30, 31, 8, 9, 10, 11, 12, 13, 14, 15] } else { [0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23] }); self.set_x(r0) }
            Movmskps | Movmskpd | Pmovmskb => { self.whole(i, 1); self.c.simd(match m { Movmskps => 0xa4, Movmskpd => 0xc4, _ => 0x64 }); self.set_reg(r0, 4) }
            Andnps | Andnpd | Pandn => { self.whole(i, 1); self.whole(i, 0); self.c.simd(0x4f); self.set_x(r0) }
            Minps | Maxps | Minpd | Maxpd => { self.whole(i, 1); self.whole(i, 0); self.c.simd(match m { Minps => 0xea, Maxps => 0xeb, Minpd => 0xf6, _ => 0xf7 }); self.set_x(r0) }
            Sqrtps | Sqrtpd => { self.whole(i, 1); self.c.simd(if m == Sqrtps { 0xe3 } else { 0xef }); self.set_x(r0) }
            Rcpps | Rsqrtps => { self.c.f32(1.0).simd(0x13); self.whole(i, 1); if m == Rsqrtps { self.c.simd(0xe3); } self.c.simd(0xe7); self.set_x(r0) }
            Rcpss | Rsqrtss => { self.c.f32(1.0); self.lowest(i, 1, 4); if m == Rsqrtss { self.c.op(0x91); } self.c.op(0x95); self.set_lowest(r0, 4) }
            Cmpps | Cmppd => {
                let (n, d) = (i.immediate(2) & 7, if m == Cmppd { 6 } else { 0 });
                let (a, b) = (self.tmp(V128), self.tmp(V128));
                self.whole(i, 0);
                self.c.set(a);
                self.whole(i, 1);
                self.c.set(b);
                match n & 3 {
                    3 => { self.c.get(a).get(a).simd(0x42 + d).get(b).get(b).simd(0x42 + d).simd(0x50); }
                    k => { self.c.get(a).get(b).simd([0x41, 0x43, 0x45][k as usize] + d); }
                }
                if n & 4 != 0 { self.c.simd(0x4d); }
                self.set_x(r0);
            }
            Cmpss | Cmpsd => {
                let (n, w) = (i.immediate(2) & 7, if m == Cmpsd { 8 } else { 4 });
                let d = if w == 8 { 6 } else { 0 };
                let ty = if w == 8 { F64 } else { F32 };
                let (a, b) = (self.tmp(ty), self.tmp(ty));
                self.lowest(i, 0, w);
                self.c.set(a);
                self.lowest(i, 1, w);
                self.c.set(b);
                let l = self.x(r0);
                self.c.get(l);
                match n & 3 {
                    3 => { self.c.get(a).get(a).op(0x5c + d).get(b).get(b).op(0x5c + d).op(0x72); }
                    k => { self.c.get(a).get(b).op([0x5b, 0x5d, 0x5f][k as usize] + d); }
                }
                if n & 4 != 0 { self.c.op(0x45); }
                // All ones, or none
                if w == 8 { self.c.op(0xad).i64(0); let t = self.tmp(I64); self.c.set(t); let t2 = self.tmp(I64); self.c.set(t2).i64(0).get(t2).op(0x7d).lane(0x1e, 0); }
                else { let t = self.tmp(I32); self.c.set(t).i32(0).get(t).op(0x6b).lane(0x1c, 0); }
                self.set_x(r0);
            }
            Ucomiss | Ucomisd | Comiss | Comisd => {
                let w = if matches!(m, Ucomisd | Comisd) { 8 } else { 4 };
                let ty = if w == 8 { F64 } else { F32 };
                let (a, b) = (self.tmp(ty), self.tmp(ty));
                self.lowest(i, 0, w);
                self.c.set(a);
                self.lowest(i, 1, w);
                self.c.set(b);
                if need != 0 { self.flags = Flags::Float { w, a, b } }
            }
            Cvtsi2sd | Cvtsi2ss => {
                let (w, to) = (Self::width(i, 1), if m == Cvtsi2sd { 8 } else { 4 });
                self.read(i, 1, w);
                self.c.op(match (w, to) { (8, 8) => 0xb9, (8, _) => 0xb4, (_, 8) => 0xb7, _ => 0xb2 });
                self.set_lowest(r0, to);
            }
            Cvttsd2si | Cvttss2si | Cvtsd2si | Cvtss2si => {
                let (from, to) = (if matches!(m, Cvttsd2si | Cvtsd2si) { 8 } else { 4 }, Self::width(i, 0));
                self.lowest(i, 1, from);
                self.c.op(match (from, matches!(m, Cvttsd2si | Cvttss2si)) { (8, true) => 0x9d, (8, _) => 0x9e, (_, true) => 0x8f, _ => 0x90 });
                self.to_int(from, to);
                self.set_reg(r0, to);
            }
            Cvtsd2ss => { self.lowest(i, 1, 8); self.c.op(0xb6); self.set_lowest(r0, 4) }
            Cvtss2sd => { self.lowest(i, 1, 4); self.c.op(0xbb); self.set_lowest(r0, 8) }
            Cvtdq2ps => { self.whole(i, 1); self.c.simd(0xfa); self.set_x(r0) }
            Cvtdq2pd | Cvtps2pd => { if i.op1_kind() == OpKind::Memory { let off = self.address(i); self.on(&[], V128, |c| { c.simd_mem(0x5d, off); }); } else { self.whole(i, 1) } self.c.simd(if m == Cvtdq2pd { 0xfe } else { 0x5f }); self.set_x(r0) }
            Cvtpd2ps => { self.whole(i, 1); self.c.simd(0x5e); self.set_x(r0) }
            Cvttps2dq | Cvtps2dq => {
                self.whole(i, 1);
                self.c.simd(if m == Cvttps2dq { 0x69 } else { 0x6a });
                let t = self.tmp(V128);
                self.c.set(t).get(t).simd(0xf8).get(t).f32(2147483648.0).simd(0x13).simd(0x46).simd(0x51);
                self.c.get(t).get(t).simd(0x42).v128(0x80000000_80000000_80000000_80000000).simd(0x4e).simd(0x50);
                self.set_x(r0);
            }
            Cvttpd2dq | Cvtpd2dq => {
                self.whole(i, 1);
                let (t, a, b) = (self.tmp(V128), self.tmp(I32), self.tmp(I32));
                self.c.set(t);
                for (k, to) in [(0, a), (1, b)] { self.c.get(t).lane(0x21, k).op(if m == Cvttpd2dq { 0x9d } else { 0x9e }); self.to_int(8, 4); self.c.set(to); }
                self.c.v128(0).get(a).lane(0x1c, 0).get(b).lane(0x1c, 1);
                self.set_x(r0);
            }
            Psllw => self.lanes_shift(i, 0x8b, 16, false), Pslld => self.lanes_shift(i, 0xab, 32, false), Psllq => self.lanes_shift(i, 0xcb, 64, false),
            Psrlw => self.lanes_shift(i, 0x8d, 16, false), Psrld => self.lanes_shift(i, 0xad, 32, false), Psrlq => self.lanes_shift(i, 0xcd, 64, false),
            Psraw => self.lanes_shift(i, 0x8c, 16, true), Psrad => self.lanes_shift(i, 0xac, 32, true),
            Pslldq | Psrldq => {
                let n = (i.immediate(1) as usize).min(16);
                let mut s = [0u8; 16];
                for k in 0..16 { s[k] = (if m == Psrldq { (k + n).min(16) } else if k >= n { k - n } else { 16 }) as u8 }
                self.whole(i, 0);
                self.c.v128(0).shuffle(s);
                self.set_x(r0);
            }
            Pextrw => { self.whole(i, 1); self.c.lane(0x19, i.immediate(2) as u8 & if is_mmx(i) { 3 } else { 7 }); if i.op0_kind() == OpKind::Memory { return false } self.set_reg(r0, 4) }
            Pinsrw => { self.whole(i, 0); self.read(i, 1, if i.op1_kind() == OpKind::Memory { 2 } else { 4 }); self.c.lane(0x1a, i.immediate(2) as u8 & if is_mmx(i) { 3 } else { 7 }); self.set_x(r0) }
            Pmulhw | Pmulhuw => {
                let (a, b) = (self.tmp(V128), self.tmp(V128));
                self.whole(i, 0);
                self.c.set(a);
                self.whole(i, 1);
                let (lo, hi) = if m == Pmulhw { (0xbc, 0xbd) } else { (0xbe, 0xbf) };
                self.c.set(b).get(a).get(b).simd(lo).get(a).get(b).simd(hi).shuffle([2, 3, 6, 7, 10, 11, 14, 15, 18, 19, 22, 23, 26, 27, 30, 31]);
                self.set_x(r0);
            }
            Pmuludq => {
                const EVEN: [u8; 16] = [0, 1, 2, 3, 8, 9, 10, 11, 0, 1, 2, 3, 8, 9, 10, 11];
                for k in 0..2 { self.whole(i, k); let t = self.tmp(V128); self.c.set(t).get(t).get(t).shuffle(EVEN); }
                self.c.simd(0xde);
                self.set_x(r0);
            }
            Psadbw => {
                let (a, b) = (self.tmp(V128), self.tmp(V128));
                self.whole(i, 0);
                self.c.set(a);
                self.whole(i, 1);
                self.c.set(b).get(a).get(b).simd(0x73).get(b).get(a).simd(0x73).simd(0x50).simd(0x7d).simd(0x7f).tee(a);
                self.c.v128(0xffffffff_00000000_ffffffff).simd(0x4e).get(a).i32(32).simd(0xcd).simd(0xce);
                self.set_x(r0);
            }
            _ => return false,
        }
        true
    }
}

fn is_mmx(i: &Instruction) -> bool { (0..i.op_count()).any(|k| i.op_kind(k) == OpKind::Register && i.op_register(k).is_mm()) }
fn is_x87(i: &Instruction) -> bool {
    let of = |f: fn(Register) -> bool| (0..i.op_count()).any(|k| i.op_kind(k) == OpKind::Register && f(i.op_register(k)));
    of(Register::is_st) || !of(Register::is_xmm) && format!("{:?}", i.mnemonic()).starts_with('F')
}
