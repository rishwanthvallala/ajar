//! Signing in with Google or GitHub.
//!
//! The authorisation-code flow with PKCE, as a full-page redirect: the pad's
//! origin is cross-origin isolated, and `Cross-Origin-Opener-Policy:
//! same-origin` severs a popup's `window.opener`, so a popup could never report
//! back. No passwords are stored and no email is sent.
//!
//! Configured from the environment, so the secrets live in the unit's
//! environment file and nowhere in the repository:
//!
//! | Variable | |
//! |---|---|
//! | `AJAR_PUBLIC_ORIGIN` | Where the browser sees the pad, e.g. `https://code.rishwanth.dev` |
//! | `AJAR_GOOGLE_CLIENT_ID`, `AJAR_GOOGLE_CLIENT_SECRET` | Google, if set |
//! | `AJAR_GITHUB_CLIENT_ID`, `AJAR_GITHUB_CLIENT_SECRET` | GitHub, if set |
//! | `AJAR_<P>_AUTHORIZE_URL`, `_TOKEN_URL`, `_USERINFO_URL` | Endpoint overrides — the checks point them at a stand-in |
//! | `AJAR_TRUSTED_ORIGINS` | Other origins of this relay's own pages whose requests may carry the sign-in, comma-separated; the public origin always may |
//!
//! A provider with no client id is simply not offered.
//!
//! What a sign-in needs between leaving and coming back — the PKCE verifier,
//! the `state`, where to go after — rides in a short-lived cookie on the
//! browser that started it, never in memory here. That binds the callback to
//! that browser: a callback URL somebody else started, sent to you, finds no
//! cookie of yours to match and signs nobody in. A `state` kept only on the
//! server lets that through — login CSRF, which signs you into the sender's
//! account so that what you make there is theirs. And there is nothing here
//! for strangers to fill by starting sign-ins they never finish.

use std::time::Duration;

use base64::Engine;
use sha2::{Digest, Sha256};

/// How long a sign-in may take between leaving and coming back.
pub const SIGN_IN_SECS: u64 = 10 * 60;

/// How long a provider gets to answer. Each call holds a blocking thread, and
/// one that never answered would hold it for good.
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(15);

pub struct Provider {
    pub id: &'static str,
    client_id: String,
    client_secret: String,
    authorize: String,
    token: String,
    userinfo: String,
    scope: &'static str,
}

/// Why a sign-in did not finish: a short code the page turns into words, and
/// the detail, which goes to the log rather than to the person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignInError {
    pub code: &'static str,
    pub detail: String,
}

impl SignInError {
    fn new(code: &'static str, detail: impl Into<String>) -> Self {
        SignInError {
            code,
            detail: detail.into(),
        }
    }
}

/// Who a provider says somebody is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub provider: &'static str,
    pub id: String,
    pub email: Option<String>,
    pub name: String,
}

/// A sign-in on its way: where to send the browser, and the cookie it has to
/// bring back.
pub struct Started {
    pub location: String,
    pub cookie: String,
}

pub struct Auth {
    pub origin: String,
    /// The origins whose pages may use the sign-in cookie: the public one and
    /// `AJAR_TRUSTED_ORIGINS`, each as a browser writes an `Origin` header.
    /// Empty when there is no public origin, which is a development relay.
    trusted: Vec<String>,
    providers: Vec<Provider>,
    http: ureq::Agent,
    /// A place for each callback being finished ([`FINISHING_AT_ONCE`]).
    finishing: tokio::sync::Semaphore,
    /// Who sees /admin: `AJAR_ADMINS`, comma-separated, each an email or
    /// `provider:id`. Empty means nobody.
    admins: Vec<String>,
}

/// Sign-ins being finished at once. Each is two requests to Google or GitHub
/// with this server's secret, on a thread that every pad's reads and saves
/// want too, and anybody can send a callback: the cookie it is checked
/// against is one they can write themselves. Without a limit, 560 sent
/// together while the provider was slow held every thread there is, and an
/// ordinary pad took 12.5 s to open (December 2026). Signing in takes well
/// under a second, so eight is several people a second.
const FINISHING_AT_ONCE: usize = 8;
/// How long a callback waits for one of those places.
const FINISHING_WAIT: std::time::Duration =
    std::time::Duration::from_millis(if cfg!(test) { 300 } else { 5_000 });

fn agent() -> ureq::Agent {
    ureq::Agent::new_with_config(
        ureq::Agent::config_builder()
            .timeout_global(Some(PROVIDER_TIMEOUT))
            .build(),
    )
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Equal, in time that does not depend on where they differ.
pub(crate) fn same(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

/// The cookie: `provider.state.verifier.issued.next`, every part URL-safe
/// base64 or digits, so a dot is only ever a separator.
fn started_cookie(provider: &str, state: &str, verifier: &str, at: u64, next: &str) -> String {
    format!(
        "{provider}.{state}.{verifier}.{at}.{}",
        b64(next.as_bytes())
    )
}

/// Check a callback against the cookie its browser brought, and say what the
/// sign-in carried: the PKCE verifier, and where to go after.
fn check_started(
    cookie: Option<&str>,
    provider: &str,
    state: &str,
    at: u64,
) -> Result<(String, String), SignInError> {
    let cookie = cookie.ok_or(SignInError::new("not_started", "no sign-in cookie"))?;
    let parts: Vec<&str> = cookie.split('.').collect();
    let [pid, nonce, verifier, issued, next] = parts[..] else {
        return Err(SignInError::new("garbled", "sign-in cookie malformed"));
    };
    if pid != provider || !same(nonce, state) {
        return Err(SignInError::new(
            "elsewhere",
            "state or provider differs from the cookie",
        ));
    }
    let issued: u64 = issued
        .parse()
        .map_err(|_| SignInError::new("garbled", "sign-in cookie time malformed"))?;
    if at.saturating_sub(issued) > SIGN_IN_SECS {
        return Err(SignInError::new(
            "expired",
            "sign-in cookie older than ten minutes",
        ));
    }
    Ok((verifier.to_string(), decode_next(next)))
}

fn decode_next(raw: &str) -> String {
    let next = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw)
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_default();
    safe_next(&next)
}

/// Where a sign-in was going, read from its cookie — for one that ends without
/// finishing, so the person is sent back where they started rather than to a
/// page they never asked for. Only ever a path on this site.
pub fn next_of(cookie: Option<&str>) -> Option<String> {
    let next = cookie?.split('.').nth(4)?;
    Some(decode_next(next))
}

impl Auth {
    pub fn from_env() -> Self {
        let var = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        let mut providers = Vec::new();
        for (id, authorize, token, userinfo, scope) in [
            (
                "google",
                "https://accounts.google.com/o/oauth2/v2/auth",
                "https://oauth2.googleapis.com/token",
                "https://openidconnect.googleapis.com/v1/userinfo",
                "openid email profile",
            ),
            (
                "github",
                "https://github.com/login/oauth/authorize",
                "https://github.com/login/oauth/access_token",
                "https://api.github.com/user",
                "read:user",
            ),
        ] {
            let up = id.to_uppercase();
            let (Some(client_id), Some(client_secret)) = (
                var(&format!("AJAR_{up}_CLIENT_ID")),
                var(&format!("AJAR_{up}_CLIENT_SECRET")),
            ) else {
                continue;
            };
            providers.push(Provider {
                id,
                client_id,
                client_secret,
                authorize: var(&format!("AJAR_{up}_AUTHORIZE_URL")).unwrap_or(authorize.into()),
                token: var(&format!("AJAR_{up}_TOKEN_URL")).unwrap_or(token.into()),
                userinfo: var(&format!("AJAR_{up}_USERINFO_URL")).unwrap_or(userinfo.into()),
                scope,
            });
        }
        let origin = var("AJAR_PUBLIC_ORIGIN").unwrap_or_default();
        let trusted = trusted_origins(&origin, &var("AJAR_TRUSTED_ORIGINS").unwrap_or_default());
        Auth {
            origin,
            trusted,
            providers,
            http: agent(),
            finishing: tokio::sync::Semaphore::new(FINISHING_AT_ONCE),
            admins: var("AJAR_ADMINS")
                .unwrap_or_default()
                .split(',')
                .map(|a| a.trim().to_lowercase())
                .filter(|a| !a.is_empty())
                .collect(),
        }
    }

    /// Whether this person is one of the operators named in `AJAR_ADMINS` —
    /// by email, which is only stored when the provider vouches for it, or
    /// by `provider:id`, which needs no email at all.
    pub fn is_admin(&self, provider: &str, provider_id: Option<&str>, email: Option<&str>) -> bool {
        let by_id = provider_id.map(|id| format!("{provider}:{id}").to_lowercase());
        let email = email.map(str::to_lowercase);
        self.admins
            .iter()
            .any(|a| Some(a) == by_id.as_ref() || (a.contains('@') && Some(a) == email.as_ref()))
    }

    /// An `Auth` with no providers, for a relay in a test: `origin` as
    /// `AJAR_PUBLIC_ORIGIN` would give it, nothing read from the environment.
    #[cfg(test)]
    pub fn for_tests(origin: &str) -> Self {
        Auth {
            origin: origin.to_string(),
            trusted: trusted_origins(origin, ""),
            providers: Vec::new(),
            http: agent(),
            finishing: tokio::sync::Semaphore::new(FINISHING_AT_ONCE),
            admins: Vec::new(),
        }
    }

    /// The same, with GitHub offered and played by whatever answers at `api`.
    #[cfg(test)]
    pub fn with_github_at(mut self, api: &str) -> Self {
        self.providers.push(Provider {
            id: "github",
            client_id: "id".into(),
            client_secret: "secret".into(),
            authorize: format!("{api}/authorize"),
            token: format!("{api}/token"),
            userinfo: format!("{api}/user"),
            scope: "read:user",
        });
        self
    }

    /// A place to finish a sign-in in, held until it is done with; `None`
    /// when none came free in time.
    pub async fn place(&self) -> Option<tokio::sync::SemaphorePermit<'_>> {
        tokio::time::timeout(FINISHING_WAIT, self.finishing.acquire())
            .await
            .ok()?
            .ok()
    }

    /// Providers someone can sign in with here.
    pub fn offered(&self) -> Vec<&'static str> {
        if self.origin.is_empty() {
            return Vec::new();
        }
        self.providers.iter().map(|p| p.id).collect()
    }

    fn provider(&self, id: &str) -> Option<&Provider> {
        if self.origin.is_empty() {
            return None;
        }
        self.providers.iter().find(|p| p.id == id)
    }

    /// Whether cookies need `Secure`: everywhere but a plain-http development
    /// origin, where a browser would refuse to keep them.
    pub fn secure(&self) -> bool {
        self.origin.starts_with("https://")
    }

    /// Whether a request's sign-in cookie may speak for it, from the `Origin`
    /// and `Sec-Fetch-Site` headers the browser sent with it.
    ///
    /// `SameSite=Lax` keeps the cookie off requests from other *sites*, and
    /// that is not enough here: preview.rishwanth.dev is the same site as the
    /// pad, and it serves whatever somebody ran in their folder. A page there
    /// could open a socket to the pad's origin and the browser would bring the
    /// owner's cookie along — and with it the owner's place in a private
    /// pad's room (audit B02, 17 October). So a cookie counts only from a page
    /// of ours: no `Origin` at all, which is a program rather than a page, or a
    /// browser's same-origin read — but not one the browser says came from
    /// another site, as an `<img>` on that page would; an `Origin` we serve;
    /// or a request the browser itself says is same-origin, which a page
    /// cannot claim — that covers a browser that sends `Origin: null` for one
    /// of our own pages because of its referrer policy. Anything else is
    /// answered as if nobody were signed in, which is still whatever the pad
    /// lets anyone do.
    ///
    /// With no public origin — a development relay, and most of the checks —
    /// there is nothing to compare with, and every cookie counts as it always
    /// has.
    pub fn trusts_cookie_from(&self, origin: Option<&str>, fetch_site: Option<&str>) -> bool {
        if self.trusted.is_empty() {
            return true;
        }
        let Some(origin) = origin else {
            return matches!(fetch_site, None | Some("none" | "same-origin"));
        };
        let origin = origin.trim().trim_end_matches('/').to_ascii_lowercase();
        self.trusted.contains(&origin) || fetch_site == Some("same-origin")
    }

    fn redirect_uri(&self, provider: &str) -> String {
        format!("{}/auth/{provider}/callback", self.origin)
    }

    /// Where to send the browser to start signing in, and the cookie it must
    /// bring back — or `None` if that provider is not set up.
    pub fn start(&self, provider: &str, next: &str) -> Option<Started> {
        let p = self.provider(provider)?;
        let state = crate::accounts::new_secret();
        let verifier = format!(
            "{}{}",
            crate::accounts::new_secret(),
            crate::accounts::new_secret()
        );
        let challenge = b64(&Sha256::digest(verifier.as_bytes()));
        let cookie = started_cookie(p.id, &state, &verifier, now(), &safe_next(next));
        let mut url = format!(
            "{}?response_type=code&client_id={}&redirect_uri={}&scope={}&state={}&code_challenge={}&code_challenge_method=S256",
            p.authorize,
            encode(&p.client_id),
            encode(&self.redirect_uri(p.id)),
            encode(p.scope),
            state,
            challenge,
        );
        if p.id == "google" {
            url.push_str("&prompt=select_account");
        }
        Some(Started {
            location: url,
            cookie,
        })
    }

    /// Finish signing in: check the callback against the cookie its browser
    /// brought, trade the code for a token, and ask the provider who this is.
    /// Blocking — it makes two HTTPS requests — so call it off the async
    /// workers. Returns where to go next as well.
    pub fn finish(
        &self,
        provider: &str,
        code: &str,
        state: &str,
        cookie: Option<&str>,
    ) -> Result<(Identity, String), SignInError> {
        let (verifier, next) = check_started(cookie, provider, state, now())?;
        let p = self.provider(provider).ok_or(SignInError::new(
            "unavailable",
            "that provider is not set up",
        ))?;
        let refused = |detail: String| SignInError::new("provider", detail);

        let token: serde_json::Value = self
            .http
            .post(&p.token)
            .header("Accept", "application/json")
            .send_form([
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", &self.redirect_uri(p.id)),
                ("client_id", &p.client_id),
                ("client_secret", &p.client_secret),
                ("code_verifier", &verifier),
            ])
            .map_err(|e| refused(format!("{} refused the sign-in: {e}", p.id)))?
            .body_mut()
            .read_json()
            .map_err(|e| refused(format!("{} answered strangely: {e}", p.id)))?;
        let access = token["access_token"]
            .as_str()
            .ok_or_else(|| refused(format!("{} gave no access token", p.id)))?;

        let me: serde_json::Value = self
            .http
            .get(&p.userinfo)
            .header("Authorization", &format!("Bearer {access}"))
            .header("Accept", "application/json")
            // GitHub refuses a request without one.
            .header("User-Agent", "ajar")
            .call()
            .map_err(|e| refused(format!("{} would not say who you are: {e}", p.id)))?
            .body_mut()
            .read_json()
            .map_err(|e| refused(format!("{} answered strangely: {e}", p.id)))?;
        identity(p.id, &me)
            .map(|id| (id, next))
            .ok_or_else(|| refused(format!("{} did not say who you are", p.id)))
    }
}

/// The origins a cookie may come from: the public one and any others named,
/// written as a browser writes an `Origin` header — scheme and host, port if
/// any, lowercase and with no trailing slash — so a comparison is a lookup.
fn trusted_origins(public: &str, others: &str) -> Vec<String> {
    if public.trim().is_empty() {
        return Vec::new();
    }
    std::iter::once(public)
        .chain(others.split(','))
        .map(|o| o.trim().trim_end_matches('/').to_ascii_lowercase())
        .filter(|o| !o.is_empty())
        .collect()
}

/// Google's userinfo has `sub`; GitHub's user has a numeric `id` and a
/// `login`, and often no `name` or public `email`.
fn identity(provider: &'static str, me: &serde_json::Value) -> Option<Identity> {
    let id = match provider {
        "google" => me["sub"].as_str()?.to_string(),
        _ => me["id"]
            .as_u64()
            .map(|n| n.to_string())
            .or_else(|| me["id"].as_str().map(str::to_string))?,
    };
    // Google says whether it has checked the address; one it has not could be
    // anybody's, and an email names an admin.
    let email = me["email"]
        .as_str()
        .filter(|_| provider != "google" || me["email_verified"].as_bool() != Some(false))
        .map(str::to_string);
    let name = me["name"]
        .as_str()
        .filter(|n| !n.is_empty())
        .or_else(|| me["login"].as_str())
        .or(email.as_deref())
        .unwrap_or("someone")
        .to_string();
    Some(Identity {
        provider,
        id,
        email,
        name,
    })
}

/// Only a path on this site — never `//elsewhere` or a full URL — so the
/// return address cannot be used to bounce someone off to another site.
///
/// Printable ASCII only. Browsers drop tabs and newlines from a URL as they
/// parse it, so `/<tab>/evil.example` passed a check for `//` here and arrived
/// as `//evil.example` — another site — once the browser had read it. Found
/// in review, 4 October, before anyone was redirected anywhere.
pub fn safe_next(next: &str) -> String {
    let printable = next.bytes().all(|b| b.is_ascii_graphic());
    if printable && next.starts_with('/') && !next.starts_with("//") && !next.contains('\\') {
        next.to_string()
    } else {
        "/dashboard".to_string()
    }
}

fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_return_address_stays_on_this_site() {
        assert_eq!(safe_next("/amber-falcon-river"), "/amber-falcon-river");
        assert_eq!(safe_next("//evil.example/x"), "/dashboard");
        assert_eq!(safe_next("https://evil.example"), "/dashboard");
        assert_eq!(safe_next("/\\evil.example"), "/dashboard");
        // What a browser strips while parsing must not hide a `//`.
        assert_eq!(safe_next("/\t/evil.example"), "/dashboard");
        assert_eq!(safe_next("/\n/evil.example"), "/dashboard");
        assert_eq!(safe_next("/\r/evil.example"), "/dashboard");
        assert_eq!(safe_next("/ /evil.example"), "/dashboard");
        assert_eq!(safe_next("/caf\u{e9}"), "/dashboard");
        assert_eq!(safe_next("/a-b-c?x=1"), "/a-b-c?x=1");
    }

    #[test]
    fn identities_from_both_providers() {
        let google = serde_json::json!({ "sub": "1093", "email": "a@b.c", "name": "Ana" });
        assert_eq!(
            identity("google", &google),
            Some(Identity {
                provider: "google",
                id: "1093".into(),
                email: Some("a@b.c".into()),
                name: "Ana".into()
            })
        );
        // GitHub: a numeric id, often no public name or email.
        let github =
            serde_json::json!({ "id": 583231, "login": "octocat", "name": null, "email": null });
        assert_eq!(
            identity("github", &github),
            Some(Identity {
                provider: "github",
                id: "583231".into(),
                email: None,
                name: "octocat".into()
            })
        );
        assert_eq!(identity("google", &serde_json::json!({})), None);
    }

    #[test]
    fn nothing_is_offered_without_a_public_origin() {
        let auth = Auth::for_tests("");
        assert!(auth.offered().is_empty());
        assert!(auth.start("google", "/").is_none());
    }

    #[test]
    fn admins_by_email_or_provider_id_and_unverified_emails_are_dropped() {
        let auth = Auth {
            admins: vec!["ana@example.com".into(), "github:583231".into()],
            ..Auth::for_tests("")
        };
        assert!(auth.is_admin("google", Some("1"), Some("Ana@Example.com")));
        assert!(auth.is_admin("github", Some("583231"), None));
        assert!(
            !auth.is_admin("google", Some("583231"), None),
            "the id is the provider's"
        );
        assert!(!auth.is_admin("github", Some("2"), Some("bo@example.com")));
        let unverified = serde_json::json!({ "sub": "9", "email": "ana@example.com", "email_verified": false, "name": "X" });
        assert_eq!(identity("google", &unverified).unwrap().email, None);
    }

    #[test]
    fn a_cookie_counts_only_from_our_own_pages() {
        let auth = Auth {
            trusted: trusted_origins(
                "https://code.rishwanth.dev/",
                " https://Ajar.rishwanth.dev ,",
            ),
            ..Auth::for_tests("https://code.rishwanth.dev")
        };
        // The pad's own page, and the other origin named as ours.
        assert!(auth.trusts_cookie_from(Some("https://code.rishwanth.dev"), Some("same-origin")));
        assert!(auth.trusts_cookie_from(Some("https://ajar.rishwanth.dev"), Some("same-site")));
        // No Origin: a program, or a browser's same-origin read.
        assert!(auth.trusts_cookie_from(None, None));
        assert!(auth.trusts_cookie_from(None, Some("same-origin")));
        // An address typed or opened from a bookmark.
        assert!(auth.trusts_cookie_from(None, Some("none")));
        // An `<img>` or a script tag sends no Origin, wherever it is.
        assert!(!auth.trusts_cookie_from(None, Some("same-site")));
        assert!(!auth.trusts_cookie_from(None, Some("cross-site")));
        // The preview origin is the same site and still not ours.
        assert!(!auth.trusts_cookie_from(Some("https://preview.rishwanth.dev"), Some("same-site")));
        assert!(!auth.trusts_cookie_from(Some("https://preview.rishwanth.dev"), None));
        assert!(!auth.trusts_cookie_from(Some("https://evil.example"), Some("cross-site")));
        // `null` from a sandboxed frame, and from our own page under a
        // referrer policy — which the browser says is same-origin.
        assert!(!auth.trusts_cookie_from(Some("null"), Some("cross-site")));
        assert!(!auth.trusts_cookie_from(Some("null"), None));
        assert!(auth.trusts_cookie_from(Some("null"), Some("same-origin")));
        // A look-alike is not a match.
        assert!(!auth.trusts_cookie_from(Some("https://code.rishwanth.dev.evil.example"), None));
        assert!(!auth.trusts_cookie_from(Some("http://code.rishwanth.dev"), None));

        // With no public origin nothing is compared, as before.
        let dev = Auth::for_tests("");
        assert!(dev.trusts_cookie_from(Some("https://evil.example"), Some("cross-site")));
    }

    #[test]
    fn a_callback_needs_the_cookie_of_the_browser_that_started_it() {
        let cookie = started_cookie("github", "the-state", "the-verifier", 1000, "/a-b-c");
        assert_eq!(
            check_started(Some(&cookie), "github", "the-state", 1060),
            Ok(("the-verifier".into(), "/a-b-c".into()))
        );
        // Somebody else's callback, in a browser that started its own
        // sign-in, or none at all.
        assert!(check_started(Some(&cookie), "github", "their-state", 1060).is_err());
        assert!(check_started(None, "github", "the-state", 1060).is_err());
        // Started with one provider, back from another.
        assert!(check_started(Some(&cookie), "google", "the-state", 1060).is_err());
        // Too long ago.
        let late = 1000 + SIGN_IN_SECS + 1;
        assert!(check_started(Some(&cookie), "github", "the-state", late).is_err());
        // Garbled, and a return address tampered with in the cookie.
        assert!(check_started(Some("github.the-state"), "github", "the-state", 1060).is_err());
        assert_eq!(
            check_started(None, "github", "the-state", 1060).map_err(|e| e.code),
            Err("not_started")
        );
        assert_eq!(
            check_started(Some(&cookie), "github", "their-state", 1060).map_err(|e| e.code),
            Err("elsewhere")
        );
        assert_eq!(next_of(Some(&cookie)), Some("/a-b-c".into()));
        assert_eq!(next_of(None), None);
        let bounced = started_cookie("github", "s", "v", 1000, "//evil.example");
        assert_eq!(next_of(Some(&bounced)), Some("/dashboard".into()));
        assert_eq!(
            check_started(Some(&bounced), "github", "s", 1000).map(|(_, next)| next),
            Ok("/dashboard".to_string())
        );
    }
}
