//! Just enough of a WebAssembly writer.

pub const I32: u8 = 0x7f;
pub const I64: u8 = 0x7e;
pub const F32: u8 = 0x7d;
pub const F64: u8 = 0x7c;
pub const V128: u8 = 0x7b;
pub const VOID: u8 = 0x40;

pub fn uleb(out: &mut Vec<u8>, mut v: u64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

pub fn sleb(out: &mut Vec<u8>, mut v: i64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if (v == 0 && b & 0x40 == 0) || (v == -1 && b & 0x40 != 0) {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

/// Instructions, written straight to their bytes; how many blocks are open in them; and whether what
/// touches memory now means the second one.
#[derive(Default, Clone)]
pub struct Code(pub Vec<u8>, pub u32, pub bool);

impl Code {
    pub fn op(&mut self, b: u8) -> &mut Self {
        match b { 0x02..=0x04 => self.1 += 1, 0x0b => self.1 = self.1.wrapping_sub(1), _ => {} }
        self.0.push(b);
        self
    }
    /// An instruction and one number after it: a local, a function, a depth.
    pub fn opn(&mut self, b: u8, n: u32) -> &mut Self {
        self.0.push(b);
        uleb(&mut self.0, n as u64);
        self
    }
    pub fn i32(&mut self, v: i32) -> &mut Self {
        self.0.push(0x41);
        sleb(&mut self.0, v as i64);
        self
    }
    pub fn i64(&mut self, v: i64) -> &mut Self {
        self.0.push(0x42);
        sleb(&mut self.0, v);
        self
    }
    pub fn f32(&mut self, v: f32) -> &mut Self {
        self.0.push(0x43);
        self.0.extend(v.to_le_bytes());
        self
    }
    pub fn f64(&mut self, v: f64) -> &mut Self {
        self.0.push(0x44);
        self.0.extend(v.to_le_bytes());
        self
    }
    pub fn get(&mut self, l: u32) -> &mut Self {
        self.opn(0x20, l)
    }
    pub fn set(&mut self, l: u32) -> &mut Self {
        self.opn(0x21, l)
    }
    pub fn tee(&mut self, l: u32) -> &mut Self {
        self.opn(0x22, l)
    }
    fn access(&mut self, align: u8, offset: u32) {
        if self.2 { self.0.extend([align | 0x40, 1]) } else { self.0.push(align) }
        uleb(&mut self.0, offset as u64);
    }
    /// A load or a store. Nothing is promised of how the address is aligned.
    pub fn mem(&mut self, b: u8, offset: u32) -> &mut Self {
        self.0.push(b);
        self.access(0, offset);
        self
    }
    /// The instructions after the prefix FC: saturating conversions, copy, fill.
    pub fn fc(&mut self, n: u32) -> &mut Self {
        self.0.push(0xfc);
        uleb(&mut self.0, n as u64);
        self
    }
    /// Between which memories, and in which.
    pub fn copy(&mut self, to: u8, from: u8) -> &mut Self {
        self.fc(10);
        self.0.extend([to, from]);
        self
    }
    pub fn fill(&mut self, to: u8) -> &mut Self {
        self.fc(11);
        self.0.push(to);
        self
    }
    pub fn simd(&mut self, n: u32) -> &mut Self {
        self.0.push(0xfd);
        uleb(&mut self.0, n as u64);
        self
    }
    pub fn simd_mem(&mut self, n: u32, offset: u32) -> &mut Self {
        self.simd(n);
        self.access(0, offset);
        self
    }
    pub fn lane(&mut self, n: u32, lane: u8) -> &mut Self {
        self.simd(n);
        self.0.push(lane);
        self
    }
    pub fn v128(&mut self, v: u128) -> &mut Self {
        self.simd(0x0c);
        self.0.extend(v.to_le_bytes());
        self
    }
    pub fn shuffle(&mut self, lanes: [u8; 16]) -> &mut Self {
        self.simd(0x0d);
        self.0.extend(lanes);
        self
    }
    /// An atomic: its access has to be aligned, and says to what.
    pub fn atomic(&mut self, n: u8, align: u8, offset: u32) -> &mut Self {
        self.0.extend([0xfe, n]);
        self.access(align, offset);
        self
    }
    pub fn if_(&mut self, ty: u8) -> &mut Self {
        self.1 += 1;
        self.0.extend([0x04, ty]);
        self
    }
    pub fn else_(&mut self) -> &mut Self {
        self.op(0x05)
    }
    pub fn end(&mut self) -> &mut Self {
        self.op(0x0b)
    }
    pub fn add(&mut self, other: &Code) -> &mut Self {
        self.0.extend_from_slice(&other.0);
        self
    }
}

/// The locals after the parameters, in the runs the format wants.
pub fn locals(out: &mut Vec<u8>, types: &[u8]) {
    let mut runs: Vec<(u32, u8)> = Vec::new();
    for &t in types {
        match runs.last_mut() {
            Some((n, last)) if *last == t => *n += 1,
            _ => runs.push((1, t)),
        }
    }
    uleb(out, runs.len() as u64);
    for (n, t) in runs {
        uleb(out, n as u64);
        out.push(t);
    }
}

pub fn section(out: &mut Vec<u8>, id: u8, body: &[u8]) {
    out.push(id);
    uleb(out, body.len() as u64);
    out.extend_from_slice(body);
}

pub fn name(out: &mut Vec<u8>, s: &str) {
    uleb(out, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}
