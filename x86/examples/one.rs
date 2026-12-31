//! Translates one function of a program that is not position-independent: `one <program> <address in hex> <how many more>`,
//! and says how long each took. The module goes to standard output.
use std::io::Write;
struct File(Vec<u8>, Vec<(u32, usize, usize)>);
impl x86::Bytes for File {
    fn read(&mut self, at: u32, out: &mut [u8]) -> usize {
        let Some((to, off, len)) = self.1.iter().find(|(to, _, len)| at >= *to && ((at - to) as usize) < *len) else { return 0 };
        let k = (at - to) as usize;
        let n = out.len().min(len - k);
        out[..n].copy_from_slice(&self.0[off + k..off + k + n]);
        n
    }
}
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let b = std::fs::read(&a[1]).unwrap();
    let q = |at: usize| u64::from_le_bytes(b[at..at + 8].try_into().unwrap()) as usize;
    let (at, n) = (q(32), b[56] as usize);
    let parts = (0..n).map(|k| at + k * 56).filter(|&p| b[p] == 1).map(|p| (q(p + 16) as u32, q(p + 8), q(p + 32))).collect();
    let entry = if a[2] == "entry" { q(24) as u32 } else { u32::from_str_radix(&a[2], 16).unwrap() };
    let t = std::time::Instant::now();
    let mut tr = x86::Translator::new();
    let m = tr.module(&mut File(b.clone(), parts), entry, a[3].parse().unwrap(), false);
    eprintln!("{} instructions, {} functions, {} bytes, {:?}", tr.counts[0], tr.counts[1], tr.counts[2], t.elapsed());
    std::io::stdout().write_all(&m).unwrap();
}
