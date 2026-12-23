//! What is on its way to the relay, and how much of it may be.
//!
//! Everything went into one queue with no end to it until 23 December. A
//! terminal running `yes` over a home's uplink put megabytes a second into it
//! and the link took one of them, so a minute later the agent held a gigabyte,
//! guests watched what had been printed a minute ago, and a kick waited behind
//! all of it: whoever the host was putting out went on typing.
//!
//! So there are two queues, and the one for the relay itself is emptied first;
//! and a terminal is read no faster than the relay takes what it prints. That
//! is how a program has always been slowed by its terminal. Nothing is dropped
//! and nothing changes places with anything else from the same terminal.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};

use ajar_proto::{Channel, Frame};
use tokio::sync::mpsc::{self, error::SendError, UnboundedReceiver, UnboundedSender};

/// How much terminal output may be on its way, from all the terminals
/// together: read from one, and not yet known to have reached the relay. A
/// quarter of a second at 8 Mbit/s, which is what a kick can be behind; and
/// over a tenth of a second's distance still two and a half megabytes a
/// second, more than a page draws.
pub const MAX_ON_ITS_WAY: usize = 256 * 1024;

/// What a frame counts for besides what is in it. A program that prints a line
/// at a time makes a frame a line, each several times as large on the wire as
/// what it says; and the relay disconnects a guest that is two thousand frames
/// behind, which on a slow link the lines that arrived together were. This holds
/// them to a thousand, and [`Gathering`] makes them fewer than that.
const A_FRAME: usize = 256;

/// How much of it goes before the relay is asked whether it has it. Typing
/// and what answers it never comes to this, so asks nothing.
const ASK_AFTER: usize = MAX_ON_ITS_WAY / 8;

/// How much terminal output is on its way.
#[derive(Default)]
pub struct OnItsWay {
    bytes: Mutex<usize>,
    fewer: Condvar,
}

impl OnItsWay {
    /// Count a read of `bytes` in, until what is returned is dropped: sent and
    /// arrived, or thrown away with nobody connected to send it to.
    pub fn count(self: &Arc<Self>, bytes: usize) -> Counted {
        let bytes = bytes + A_FRAME;
        *self.bytes.lock().expect("count poisoned") += bytes;
        Counted {
            of: self.clone(),
            bytes,
        }
    }

    /// Wait for there to be room for more, unless `over`: a terminal somebody
    /// closed is read to its end whatever is ahead, or its shell never ends.
    pub fn wait_for_room(&self, over: impl Fn() -> bool) {
        let bytes = self.bytes.lock().expect("count poisoned");
        drop(
            self.fewer
                .wait_while(bytes, |bytes| *bytes >= MAX_ON_ITS_WAY && !over())
                .expect("count poisoned"),
        );
    }

    #[cfg(test)]
    pub fn now(&self) -> usize {
        *self.bytes.lock().expect("count poisoned")
    }

    /// Have everyone waiting ask again whether it is over for them.
    pub fn wake(&self) {
        let _bytes = self.bytes.lock().expect("count poisoned");
        self.fewer.notify_all();
    }
}

/// Some terminal output, for as long as it is on its way.
pub struct Counted {
    of: Arc<OnItsWay>,
    bytes: usize,
}

impl Counted {
    /// Take in what came after, which goes in the same frame.
    pub fn with(&mut self, mut other: Counted) {
        self.bytes += other.bytes - A_FRAME;
        other.bytes = A_FRAME;
    }
}

impl Drop for Counted {
    fn drop(&mut self) {
        if self.bytes > 0 {
            *self.of.bytes.lock().expect("count poisoned") -= self.bytes;
            self.of.fewer.notify_all();
        }
    }
}

/// A frame waiting for its turn, and what it counts for.
pub struct Queued {
    pub frame: Frame,
    pub counted: Option<Counted>,
}

/// Where frames are put to be sent.
#[derive(Clone)]
pub struct Outbound {
    to_the_relay: UnboundedSender<Frame>,
    to_guests: UnboundedSender<Queued>,
}

/// Where they are taken from.
pub struct Waiting {
    to_the_relay: UnboundedReceiver<Frame>,
    to_guests: UnboundedReceiver<Queued>,
}

pub fn queues() -> (Outbound, Waiting) {
    let (relay_tx, relay_rx) = mpsc::unbounded_channel();
    let (guests_tx, guests_rx) = mpsc::unbounded_channel();
    (
        Outbound {
            to_the_relay: relay_tx,
            to_guests: guests_tx,
        },
        Waiting {
            to_the_relay: relay_rx,
            to_guests: guests_rx,
        },
    )
}

impl Outbound {
    /// Send a frame: what is for the relay — a kick, the lock — ahead of
    /// everything, and the rest in turn.
    pub fn send(&self, frame: Frame) -> Result<(), SendError<Frame>> {
        if frame.channel == Channel::Control {
            return self.to_the_relay.send(frame);
        }
        self.send_in_turn(frame, None)
    }

    /// Send a frame after all those before it, whatever it is.
    pub fn send_in_turn(
        &self,
        frame: Frame,
        counted: Option<Counted>,
    ) -> Result<(), SendError<Frame>> {
        self.to_guests
            .send(Queued { frame, counted })
            .map_err(|e| SendError(e.0.frame))
    }
}

impl Waiting {
    pub async fn recv(&mut self) -> Option<Queued> {
        tokio::select! {
            biased;
            Some(frame) = self.to_the_relay.recv() => Some(Queued { frame, counted: None }),
            queued = self.to_guests.recv() => queued,
        }
    }
}

/// Output of one terminal kept back for more of it to go in the same frame,
/// while the relay is some way behind what it was sent. It waits for an answer
/// that is on its way and no longer, so nothing typed waits at all.
#[derive(Default)]
pub struct Gathering(Option<Queued>);

impl Gathering {
    /// What to send now that `next` has been taken from the queue, in order.
    pub fn then(&mut self, mut next: Queued, behind: bool) -> impl Iterator<Item = Queued> {
        // Not terminal output, and so sent; after what was kept back, unless it
        // is for the relay, which is ahead of everything.
        let Some(counted) = next.counted.take() else {
            let before = match next.frame.channel {
                Channel::Control => None,
                _ => self.0.take(),
            };
            return [before, Some(next)].into_iter().flatten();
        };
        let mut before = None;
        match &mut self.0 {
            Some(Queued {
                frame,
                counted: Some(so_far),
            }) if frame.stream_id == next.frame.stream_id => {
                frame.payload.extend_from_slice(&next.frame.payload);
                so_far.with(counted);
            }
            kept => {
                next.counted = Some(counted);
                before = kept.replace(next);
            }
        }
        let now = self
            .0
            .take_if(|kept| !behind || kept.frame.payload.len() >= ASK_AFTER);
        [before, now].into_iter().flatten()
    }

    /// What was kept back, once the relay has caught up.
    pub fn caught_up(&mut self) -> Option<Queued> {
        self.0.take()
    }
}

/// Terminal output that has been written to the socket and may still be in it.
///
/// A socket takes megabytes before it says it is full, all of them ahead of a
/// kick, so its having taken a frame says nothing about the link. The relay
/// answers a ping when it has read everything before it, as every relay there
/// has been does, and that does.
#[derive(Default)]
pub struct Unanswered {
    /// Sent since the last question.
    since: Vec<Counted>,
    asked: VecDeque<(u64, Vec<Counted>)>,
    questions: u64,
}

impl Unanswered {
    /// Some was sent. What to ping with, when it is time to ask.
    pub fn sent(&mut self, counted: Counted) -> Option<Vec<u8>> {
        self.since.push(counted);
        if self.since.iter().map(|c| c.bytes).sum::<usize>() < ASK_AFTER {
            return None;
        }
        self.questions += 1;
        let since = std::mem::take(&mut self.since);
        self.asked.push_back((self.questions, since));
        Some(self.questions.to_be_bytes().to_vec())
    }

    /// Whether the relay has questions to answer still, more than it would
    /// have on a link that keeps up.
    pub fn behind(&self) -> bool {
        self.asked.len() > 1
    }

    /// The relay answered a ping. One answer may do for several.
    pub fn answered(&mut self, question: &[u8]) {
        let Ok(question) = question.try_into().map(u64::from_be_bytes) else {
            return;
        };
        while self.asked.front().is_some_and(|(n, _)| *n <= question) {
            self.asked.pop_front();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ajar_proto::{Control, TARGET_ALL};

    #[tokio::test]
    async fn what_is_for_the_relay_goes_first_and_the_rest_in_turn() {
        let (out, mut waiting) = queues();
        for n in 0..3u8 {
            out.send(Frame::stream(Channel::Pty, 1, TARGET_ALL, vec![n]))
                .unwrap();
        }
        let control = |msg| Frame::json(Channel::Control, TARGET_ALL, msg).unwrap();
        out.send(control(&Control::Kick { participant_id: 2 }))
            .unwrap();
        out.send(control(&Control::Lock { locked: true })).unwrap();
        // The last word waits for the last edits.
        out.send_in_turn(control(&Control::Close), None).unwrap();
        drop(out);

        let mut order = Vec::new();
        while let Some(queued) = waiting.recv().await {
            order.push(match queued.frame.channel {
                Channel::Control => format!("{:?}", queued.frame.parse_json::<Control>().unwrap()),
                _ => format!("{:?}", queued.frame.payload),
            });
        }
        assert_eq!(
            order,
            [
                "Kick { participant_id: 2 }",
                "Lock { locked: true }",
                "[0]",
                "[1]",
                "[2]",
                "Close"
            ]
        );
    }

    #[test]
    fn there_is_room_again_when_the_relay_says_it_has_it() {
        let way = Arc::new(OnItsWay::default());
        let on_its_way = || *way.bytes.lock().unwrap();
        let mut sent = Unanswered::default();
        // Typing asks nothing.
        assert!(sent.sent(way.count(10)).is_none());
        assert_eq!(on_its_way(), 10 + A_FRAME);
        // Then enough to ask, twice.
        let first = sent.sent(way.count(ASK_AFTER)).expect("a question");
        let second = sent.sent(way.count(ASK_AFTER + 5)).expect("another");
        // A ping of the usual kind is not an answer to either.
        sent.answered(b"");
        assert_eq!(on_its_way(), 2 * ASK_AFTER + 15 + 3 * A_FRAME);
        sent.answered(&first);
        assert_eq!(on_its_way(), ASK_AFTER + 5 + A_FRAME);
        sent.answered(&second);
        assert_eq!(on_its_way(), 0);
        // And when the connection goes, with everything that was in it.
        assert!(sent.sent(way.count(MAX_ON_ITS_WAY)).is_some());
        drop(sent);
        assert_eq!(on_its_way(), 0);
        way.wait_for_room(|| false);
    }

    #[test]
    fn output_gathers_while_the_relay_is_behind_and_keeps_its_place() {
        let way = Arc::new(OnItsWay::default());
        let output = |terminal, text: &str| Queued {
            frame: Frame::stream(Channel::Pty, terminal, TARGET_ALL, text.as_bytes().to_vec()),
            counted: Some(way.count(text.len())),
        };
        let other = |channel| Queued {
            frame: Frame::stream(channel, 0, TARGET_ALL, b"{}".to_vec()),
            counted: None,
        };
        let mut kept = Gathering::default();
        let mut sent = |queued: Queued, behind| -> Vec<(u32, String)> {
            kept.then(queued, behind)
                .map(|q| {
                    let said = String::from_utf8(q.frame.payload).unwrap();
                    (q.frame.stream_id, said)
                })
                .collect()
        };
        let said = |terminal: u32, text: &str| (terminal, text.to_string());
        // Keeping up: each as it comes.
        assert_eq!(sent(output(1, "a"), false), [said(1, "a")]);
        // Behind: together, until another terminal's or anything else's turn.
        assert!(sent(output(1, "b"), true).is_empty());
        assert!(sent(output(1, "c"), true).is_empty());
        assert_eq!(*way.bytes.lock().unwrap(), 2 + A_FRAME);
        assert_eq!(sent(output(2, "d"), true), [said(1, "bc")]);
        assert_eq!(sent(other(Channel::Control), true), [said(0, "{}")]);
        assert_eq!(
            sent(other(Channel::Pty), true),
            [said(2, "d"), said(0, "{}")]
        );
        // No longer than makes a frame worth sending.
        assert!(sent(output(1, "e"), true).is_empty());
        let long = "f".repeat(ASK_AFTER);
        assert_eq!(sent(output(1, &long), true), [said(1, &format!("e{long}"))]);
        // And what is left goes when the relay has caught up.
        assert!(sent(output(1, "g"), true).is_empty());
        assert_eq!(kept.caught_up().unwrap().frame.payload, b"g");
        assert_eq!(*way.bytes.lock().unwrap(), 0);
    }
}
