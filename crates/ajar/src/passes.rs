//! Who the host has let in, by the secret their page keeps, and who it has
//! put out.
//!
//! The relay enforces both. What is here is for when it cannot: a relay that
//! has restarted knows nobody, and is told the hashes of the secrets of
//! everyone let in, so that a locked session takes its own guests back; and a
//! kick pressed while the relay cannot be reached is not one until it is told.

use std::collections::{BTreeSet, HashMap};

use sha2::{Digest, Sha256};

use crate::client::Admitted;

/// Secrets a session remembers having let in: as many as the relay does.
const MAX_ADMITTED: usize = 1024;

pub struct Passes {
    /// Shared with the relay connection, whose hello carries them.
    admitted: Admitted,
    /// Which of them each guest here introduced themselves with. By the number
    /// the relay gave them, which is theirs for one connection: a relay that
    /// has restarted, or let the session go, counts from the start again.
    by_guest: HashMap<u32, String>,
    /// Put out by the host, and not yet said by the relay to have left.
    kicked: BTreeSet<u32>,
}

impl Passes {
    pub fn new(admitted: Admitted) -> Self {
        Self {
            admitted,
            by_guest: HashMap::new(),
            kicked: BTreeSet::new(),
        }
    }

    /// The relay has given `id` to somebody arriving. Whatever was known of it
    /// was about whoever had it last.
    pub fn arrived(&mut self, id: u32) {
        self.by_guest.remove(&id);
        self.kicked.remove(&id);
    }

    /// A guest said who they are, and with it their page's secret. The first
    /// one they say is theirs, and is what a kick revokes: each more was let in
    /// as well, and a guest who had said two was back in a locked session, once
    /// kicked, with the one that was not the last.
    pub fn introduced(&mut self, id: u32, secret: &str) {
        if self.by_guest.contains_key(&id) || self.kicked.contains(&id) {
            return;
        }
        let hash: String = Sha256::digest(secret.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if let Ok(mut set) = self.admitted.lock() {
            if set.len() < MAX_ADMITTED {
                set.insert(hash.clone());
            }
        }
        self.by_guest.insert(id, hash);
    }

    /// They have gone. Their secret stays vouched for: leaving looks exactly
    /// like a blip.
    pub fn left(&mut self, id: u32) {
        self.by_guest.remove(&id);
        self.kicked.remove(&id);
    }

    /// Out for good, past a relay restart too.
    pub fn kick(&mut self, id: u32) {
        if let Some(hash) = self.by_guest.remove(&id) {
            if let Ok(mut set) = self.admitted.lock() {
                set.remove(&hash);
            }
        }
        self.kicked.insert(id);
    }

    /// Whether the host has put them out, however long the relay takes over
    /// it: nothing they still send is to be acted on.
    pub fn is_kicked(&self, id: u32) -> bool {
        self.kicked.contains(&id)
    }

    /// The relay is back, and says these are here: which of them it still has
    /// to be told to put out. Any other has gone without being told.
    pub fn still_here(&mut self, here: &[u32]) -> Vec<u32> {
        self.kicked.retain(|id| here.contains(id));
        self.kicked.iter().copied().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn passes() -> (Passes, Admitted) {
        let admitted = Admitted::default();
        (Passes::new(admitted.clone()), admitted)
    }

    fn vouched(admitted: &Admitted, secret: &str) -> bool {
        let hash: String = Sha256::digest(secret.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        admitted.lock().unwrap().contains(&hash)
    }

    #[test]
    fn a_kick_takes_away_everything_a_guest_said() {
        let (mut p, admitted) = passes();
        p.arrived(2);
        p.introduced(2, "hers");
        p.introduced(2, "her-second");
        // Said again whenever the host comes back, which is no news.
        p.introduced(2, "hers");
        assert!(vouched(&admitted, "hers") && !vouched(&admitted, "her-second"));
        p.kick(2);
        p.introduced(2, "her-third");
        assert!(admitted.lock().unwrap().is_empty(), "{admitted:?}");
    }

    #[test]
    fn a_number_given_again_is_somebody_else() {
        // The relay restarted: everyone is new to it, and whoever was quickest
        // back has the number somebody else had. Their secret is the one to
        // vouch for now, and the one a kick revokes.
        let (mut p, admitted) = passes();
        p.arrived(2);
        p.introduced(2, "ana");
        p.arrived(2);
        p.introduced(2, "bo");
        assert!(vouched(&admitted, "ana") && vouched(&admitted, "bo"));
        p.kick(2);
        assert!(
            vouched(&admitted, "ana"),
            "ana was put out for bo, and could not come back"
        );
        assert!(!vouched(&admitted, "bo"));
        // Nor is the next to be given it the one put out.
        p.arrived(2);
        assert!(!p.is_kicked(2));
        p.introduced(2, "cy");
        assert!(vouched(&admitted, "cy"));
    }

    #[test]
    fn a_blip_of_the_host_s_changes_nobody() {
        // The relay kept the session, and the numbers: whoever has one is who
        // had it, and cannot use the gap to say another secret.
        let (mut p, admitted) = passes();
        p.arrived(2);
        p.introduced(2, "hers");
        assert!(p.still_here(&[2]).is_empty());
        p.introduced(2, "her-second");
        p.kick(2);
        assert!(admitted.lock().unwrap().is_empty());
    }

    #[test]
    fn a_kick_the_relay_did_not_hear_is_told_to_it_again() {
        let (mut p, _) = passes();
        for id in [2, 3, 4] {
            p.arrived(id);
        }
        p.kick(2);
        p.kick(3);
        assert!(p.is_kicked(2));
        // Three went by themselves meanwhile, and is not to be asked after.
        assert_eq!(p.still_here(&[2, 4]), [2]);
        // Not done until it is said to be.
        assert_eq!(p.still_here(&[2, 4]), [2]);
        p.left(2);
        assert!(p.still_here(&[2, 4]).is_empty());
        // A relay that restarted has nobody by that number to put out.
        p.kick(4);
        assert!(p.still_here(&[]).is_empty() && !p.is_kicked(4));
    }
}
