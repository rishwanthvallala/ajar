//! Who gets which limits: the free plan, or the paid one.
//!
//! Every limit a person meets has two values (`deploy/limits.env`): the free
//! plan's, for everyone not signed in and every account not paying, and the
//! paid plan's, higher. A pad is held to its owner's plan, so an anonymous pad
//! is a free one; what an address may add in a day follows whoever is
//! writing; an account's own room follows its plan. The store's ceiling and
//! an anonymous pad's lease are the server's, and have one value.
//!
//! One limit has a third value since 9 December: the files a pad may hold.
//! A pad that is an account's holds more than one that is nobody's, on the
//! free plan too ([`Tier`]) — 1,500 against 500 — because a pad somebody
//! signed in to make is a project, and a project dragged in whole is past
//! 500 files long before it is past 50 MB.
//!
//! An account is on the paid plan while a payment holds it there (billing.rs:
//! ₹99 for 30 days, with UPI), or when the relay's configuration names it —
//! `AJAR_PAID_ACCOUNTS`, comma-separated, each an email or `provider:id`,
//! matched as `AJAR_ADMINS` is, and kept on the box with the other secrets
//! rather than in the repository. `Accounts::standing` says which.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Plan {
    Free,
    Paid,
}

/// What a pad is held to, by whose it is: nobody's, an account's on the free
/// plan, or an account's on the paid one. `Open` and `Account` are both the
/// free plan; they differ in the files a pad may hold and in nothing else.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    Open,
    Account,
    Paid,
}

impl Tier {
    /// A pad's tier from its owner's plan, or `None` for a pad nobody owns.
    pub fn of(owner: Option<Plan>) -> Self {
        match owner {
            None => Tier::Open,
            Some(Plan::Free) => Tier::Account,
            Some(Plan::Paid) => Tier::Paid,
        }
    }

    /// The plan it is on, which is what a person is told.
    pub fn plan(self) -> Plan {
        match self {
            Tier::Open | Tier::Account => Plan::Free,
            Tier::Paid => Plan::Paid,
        }
    }
}

/// One limit, or a set of them, for each plan.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct Tiered<T> {
    pub free: T,
    pub paid: T,
}

impl<T: Copy> Tiered<T> {
    pub fn of(&self, plan: Plan) -> T {
        match plan {
            Plan::Free => self.free,
            Plan::Paid => self.paid,
        }
    }
}

/// The accounts on the paid plan, as configured.
#[derive(Debug, Clone, Default)]
pub struct PaidList(Vec<String>);

impl PaidList {
    /// `AJAR_PAID_ACCOUNTS` as written: commas between, case and spaces aside.
    pub fn parse(text: &str) -> Self {
        PaidList(
            text.split(',')
                .map(|a| a.trim().to_lowercase())
                .filter(|a| !a.is_empty())
                .collect(),
        )
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    /// Whether this person is named: by `provider:id`, which needs no email,
    /// or by email, which is only stored when the provider vouches for it.
    pub fn includes(&self, provider: &str, provider_id: Option<&str>, email: Option<&str>) -> bool {
        let by_id = provider_id.map(|id| format!("{provider}:{id}").to_lowercase());
        let email = email.map(str::to_lowercase);
        self.0
            .iter()
            .any(|a| Some(a) == by_id.as_ref() || (a.contains('@') && Some(a) == email.as_ref()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_paid_account_is_named_by_email_or_provider_id() {
        let paid = PaidList::parse(" Ana@Example.com, github:583231 ,,");
        assert_eq!(paid.len(), 2);
        assert!(paid.includes("google", Some("1"), Some("ana@example.com")));
        assert!(paid.includes("github", Some("583231"), None));
        assert!(
            !paid.includes("google", Some("583231"), None),
            "an id is a provider's"
        );
        assert!(!paid.includes("github", Some("2"), Some("bo@example.com")));
        assert!(!PaidList::default().includes("github", Some("583231"), Some("ana@example.com")));
    }

    #[test]
    fn a_pad_s_tier_is_its_owner_s_and_nobody_s_is_open() {
        assert_eq!(Tier::of(None), Tier::Open);
        assert_eq!(Tier::of(Some(Plan::Free)), Tier::Account);
        assert_eq!(Tier::of(Some(Plan::Paid)), Tier::Paid);
        assert_eq!(Tier::Open.plan(), Plan::Free);
        assert_eq!(Tier::Account.plan(), Plan::Free);
        assert_eq!(Tier::Paid.plan(), Plan::Paid);
    }

    #[test]
    fn each_plan_has_its_own_value() {
        let t = Tiered { free: 1, paid: 2 };
        assert_eq!(t.of(Plan::Free), 1);
        assert_eq!(t.of(Plan::Paid), 2);
    }
}
