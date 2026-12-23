//! A stored file read back as its own bytes, without loading it.
//!
//! A blob is the JSON string its file is sent as in a pad, so to send one
//! file by itself the string has to come off it — the quotes, the escapes,
//! and for a file that is not text the base64. `GET …/files/{path}` did that
//! to the whole file at once, two and three copies of it, and six reads of
//! one 48 MB file together had the relay killed by its own memory limit,
//! every session with it (review of 23 December). Here it comes out a piece
//! at a time: whatever the file's size, a read costs a piece.

use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

use base64::alphabet::STANDARD;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use base64::Engine;

use super::splice::{escape, Error};

/// Base64 as a file may hold it. A write is held to whole groups now
/// (`Base64Shape`), and until 23 December was not: what was stored without
/// its padding, or with bits left over in its last character, is the file
/// all the same, and refusing to read it helped nobody.
const LENIENT: GeneralPurpose = GeneralPurpose::new(
    &STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

pub struct Plain {
    src: BufReader<File>,
    /// Whether the text is base64, to be decoded.
    base64: bool,
    /// Base64 read and not yet a whole group of four.
    rest: Vec<u8>,
    /// Past the closing quote.
    ended: bool,
}

impl Plain {
    /// A blob of `stored` bytes, holding `size` bytes of text, and how many
    /// bytes it is as a file: its text's, or what its base64 decodes to.
    pub fn open(
        mut file: File,
        base64: bool,
        size: u64,
        stored: u64,
    ) -> Result<(Self, u64), Error> {
        let bytes = if base64 {
            // The last two characters and the closing quote say how much of
            // the last group is padding.
            let mut end = [0u8; 3];
            let tail = stored.min(3);
            file.seek(SeekFrom::Start(stored - tail))?;
            file.read_exact(&mut end[..tail as usize])?;
            file.seek(SeekFrom::Start(0))?;
            let padding = end.iter().filter(|&&b| b == b'=').count() as u64;
            let chars = size.saturating_sub(padding);
            // A character over a group is six bits, which is no byte.
            chars / 4 * 3 + [0, 0, 1, 2][(chars % 4) as usize]
        } else {
            size
        };
        let mut src = BufReader::with_capacity(64 * 1024, file);
        let mut quote = [0u8; 1];
        src.read_exact(&mut quote)?;
        if quote[0] != b'"' {
            return Err(Error::Corrupt);
        }
        Ok((
            Plain {
                src,
                base64,
                rest: Vec::new(),
                ended: false,
            },
            bytes,
        ))
    }

    /// The next piece, `size` bytes at the most or a few over; empty once
    /// everything has been read.
    pub fn next(&mut self, size: usize) -> Result<Vec<u8>, Error> {
        let mut text = std::mem::take(&mut self.rest);
        text.reserve_exact(size + 4);
        while !self.ended && text.len() < size.max(4) {
            let buf = self.src.fill_buf()?;
            match buf.first() {
                // Ended without its closing quote.
                None => return Err(Error::Corrupt),
                Some(b'"') => {
                    self.src.consume(1);
                    self.ended = true;
                }
                Some(b'\\') => {
                    let (_, _, ch, _) = escape(&mut self.src)?;
                    text.extend_from_slice(ch.encode_utf8(&mut [0u8; 4]).as_bytes());
                }
                Some(_) => {
                    let run = buf
                        .iter()
                        .take(size.max(4) - text.len())
                        .position(|&b| b == b'"' || b == b'\\')
                        .unwrap_or(buf.len().min(size.max(4) - text.len()));
                    text.extend_from_slice(&buf[..run]);
                    self.src.consume(run);
                }
            }
        }
        if !self.base64 {
            return Ok(text);
        }
        if self.ended {
            while text.last() == Some(&b'=') {
                text.pop();
            }
            if text.len() % 4 == 1 {
                text.pop();
            }
        } else {
            self.rest = text.split_off(text.len() / 4 * 4);
        }
        LENIENT.decode(&text).map_err(|_| Error::Corrupt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `text` stored as the store writes it, and read back in pieces of
    /// `size`: how many bytes it was said to be, and what it was.
    fn read_back(text: &str, base64: bool, size: usize) -> (u64, Vec<u8>) {
        let stored = serde_json::to_string(text).unwrap();
        stored_as(&stored, text.len() as u64, base64, size).unwrap()
    }

    fn stored_as(
        stored: &str,
        size: u64,
        base64: bool,
        piece: usize,
    ) -> Result<(u64, Vec<u8>), Error> {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!(
            "ajar-plain-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::write(&path, stored).unwrap();
        let opened = Plain::open(
            File::open(&path).unwrap(),
            base64,
            size,
            stored.len() as u64,
        );
        std::fs::remove_file(&path).unwrap();
        let (mut plain, bytes) = opened?;
        let mut out = Vec::new();
        loop {
            let next = plain.next(piece)?;
            assert!(next.len() <= piece.max(4) + 4, "a piece of {}", next.len());
            if next.is_empty() {
                return Ok((bytes, out));
            }
            out.extend(next);
        }
    }

    #[test]
    fn text_comes_back_as_it_was_whatever_the_pieces() {
        let text = "a \"quoted\" line\n\tand a \\ and \u{1}\u{7f} caf\u{e9} \u{2028} \u{1f600}\r\n"
            .repeat(40);
        for size in [1, 2, 3, 4, 5, 7, 64, 1000, 1 << 20] {
            let (bytes, back) = read_back(&text, false, size);
            assert_eq!(bytes, text.len() as u64);
            assert_eq!(back, text.as_bytes(), "in pieces of {size}");
        }
        assert_eq!(read_back("", false, 64), (0, Vec::new()));
        // Escaped as JSON may be and the store does not.
        let (_, back) = stored_as(r#""\u00e9\ud83d\ude00\/""#, 7, false, 3).unwrap();
        assert_eq!(back, "\u{e9}\u{1f600}/".as_bytes());
    }

    #[test]
    fn base64_comes_back_as_what_it_is_of() {
        for len in [0, 1, 2, 3, 4, 5, 100, 3001] {
            let of: Vec<u8> = (0..len).map(|i| (i * 7 % 256) as u8).collect();
            let text = base64::engine::general_purpose::STANDARD.encode(&of);
            for size in [1, 4, 5, 6, 7, 64, 1 << 20] {
                assert_eq!(
                    read_back(&text, true, size),
                    (len as u64, of.clone()),
                    "{len} in pieces of {size}"
                );
            }
        }
    }

    #[test]
    fn base64_kept_from_before_it_was_held_to_whole_groups_is_read() {
        // Each was taken until 23 December, and answered with a 500 after.
        for (text, of) in [
            ("AAECAw", &[0u8, 1, 2, 3][..]),
            ("AAE", &[0, 1]),
            // Bits left over in the last character.
            ("AAF=", &[0, 1]),
            // A character over a group: six bits, which is no byte.
            ("AAECA", &[0, 1, 2]),
        ] {
            for size in [1, 4, 5, 64] {
                assert_eq!(
                    read_back(text, true, size),
                    (of.len() as u64, of.to_vec()),
                    "{text}"
                );
            }
        }
    }

    #[test]
    fn a_blob_cut_short_is_not_passed_off_as_the_file() {
        for stored in ["", "\"half a fi", "no quote at all"] {
            assert!(
                stored_as(stored, 9, false, 4).is_err(),
                "{stored:?} was read"
            );
        }
    }
}
