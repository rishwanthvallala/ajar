//! The HTTP side of accounts: signing in and out, and the dashboard's API.
//!
//! The session is a cookie on the pad's origin. State-changing requests also
//! need `X-Ajar: 1`, which a cross-site form cannot send; with the cookie
//! `SameSite=Lax`, a cross-site POST carries no session in the first place.

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::accounts::{Access, AccountError, Edit, PadInfo, Role, User, View};
use crate::AppState;

pub(crate) type Refusal = (StatusCode, String);

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/auth/{provider}/start", get(start))
        .route("/auth/{provider}/callback", get(callback))
        .route("/auth/logout", post(logout))
        .route("/api/me", get(me).delete(delete_me))
        .route("/api/my/pads", get(my_pads).post(create_pad))
        .route("/api/my/names/{name}", get(name_free))
        .route(
            "/api/my/pads/{name}",
            get(one_pad).delete(delete_pad).patch(set_access),
        )
        .route("/api/my/pads/{name}/links", post(new_link))
        .route("/api/my/pads/{name}/links/{id}", delete(revoke_link))
        .route_layer(axum::middleware::map_response(kept_nowhere))
}

/// Who somebody is, their pads' link codes, what they paid: for the page that
/// asked, and for no browser's cache or proxy on the way.
pub(crate) async fn kept_nowhere(mut response: Response) -> Response {
    response
        .headers_mut()
        .entry(header::CACHE_CONTROL)
        .or_insert(header::HeaderValue::from_static("no-store"));
    response
}

/// An account's write turn: a save to one of its pads holds it, and asks who
/// may save once it has it. So whatever takes that from anyone does so first,
/// and then waits for the turn: the saves queued before it are refused as
/// their turns come rather than waited for, and once the turn is here the one
/// that was being written is in, and none can follow it. Said to the owner,
/// or the files taken away, after that.
pub(crate) async fn write_turn(state: &AppState, account: i64) -> tokio::sync::OwnedMutexGuard<()> {
    let turn = state
        .account_writes
        .lock()
        .entry(account)
        .or_default()
        .clone();
    turn.lock_owned().await
}

/// Run account-store work off the async workers. Every call is a few rows by
/// key, but it is still a file and a lock.
pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(f)
        .await
        .expect("account work panicked")
}

fn cookie_name(state: &AppState) -> &'static str {
    // `__Host-` binds the cookie to this exact origin, path `/`, `Secure`. A
    // plain-http development origin cannot use it, so it gets a plain name.
    if state.auth.secure() {
        "__Host-ajar"
    } else {
        "ajar"
    }
}

/// The cookie a sign-in leaves on the browser that started it. See `auth.rs`.
fn sign_in_cookie_name(state: &AppState) -> &'static str {
    if state.auth.secure() {
        "__Host-ajar-signin"
    } else {
        "ajar-signin"
    }
}

pub(crate) fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_string())
}

/// `Set-Cookie` for one of ours: `None` clears it.
fn set_cookie(state: &AppState, name: &str, value: Option<&str>, max_age: u64) -> String {
    format!(
        "{name}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{}",
        value.unwrap_or(""),
        if value.is_some() { max_age } else { 0 },
        if state.auth.secure() { "; Secure" } else { "" }
    )
}

/// The session token from the request's cookies, if any — and only from a
/// page of ours, or a program: a cookie a same-site page brought along speaks
/// for nobody ([`crate::auth::Auth::trusts_cookie_from`]). Everything that
/// asks who is signed in comes through here, the pad's socket among them.
pub fn session_token(state: &AppState, headers: &HeaderMap) -> Option<String> {
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    let site = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok());
    if !state.auth.trusts_cookie_from(origin, site) {
        return None;
    }
    cookie(headers, cookie_name(state))
}

pub async fn signed_in(state: &AppState, headers: &HeaderMap) -> Option<User> {
    // No cookie, no trip: most requests are from someone not signed in.
    session_token(state, headers)?;
    as_caller(state, headers, |_, user| user).await
}

/// Who is signed in, and whatever `then` asks the account store about them,
/// in one trip to the blocking pool. Each question was a trip of its own — the
/// session, then the pad's access, then the plan — and on two CPUs the trips
/// cost more than the questions (12 November, docs/dev/scaling.md).
pub async fn as_caller<T: Send + 'static>(
    state: &AppState,
    headers: &HeaderMap,
    then: impl FnOnce(&crate::accounts::Accounts, Option<User>) -> T + Send + 'static,
) -> T {
    let token = session_token(state, headers);
    let accounts = state.accounts.clone();
    blocking(move || {
        let user = token.and_then(|token| accounts.session(&token));
        then(&accounts, user)
    })
    .await
}

/// What a caller is told when who may do what to a pad could not be looked
/// up. Retryable, and not the caller's doing — a 503, not a 403: the page
/// says the server is unreachable and tries again, rather than that the pad
/// is private, which might be untrue.
pub const UNCHECKED: (StatusCode, &str) = (
    StatusCode::SERVICE_UNAVAILABLE,
    "the server could not check who may open this pad — try again in a moment",
);

/// What the caller may do with a pad: their session if they have one, the
/// code in `X-Pad-Code` if they sent one.
///
/// An error rather than an answer when the account store cannot say. It used
/// to read a failed lookup as "no row", and no row is an anonymous pad that
/// everyone may edit — so a broken database opened every private pad to
/// anyone (audit B01, 17 October). Nothing is granted on a lookup that failed.
pub async fn access(
    state: &AppState,
    headers: &HeaderMap,
    name: &str,
) -> Result<Access, (StatusCode, &'static str)> {
    let code = headers
        .get("x-pad-code")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let pad = name.to_string();
    as_caller(state, headers, move |accounts, user| {
        accounts.access(&pad, user.map(|u| u.id), code.as_deref())
    })
    .await
    .map_err(|e| {
            tracing::error!(pad = %name, error = %e.message(), "could not look up who may open a pad; refused");
            UNCHECKED
        })
}

pub(crate) fn intended(headers: &HeaderMap) -> Result<(), Refusal> {
    if headers.get("x-ajar").and_then(|v| v.to_str().ok()) == Some("1") {
        Ok(())
    } else {
        Err((StatusCode::FORBIDDEN, "missing X-Ajar header".into()))
    }
}

pub(crate) async fn require_user(state: &AppState, headers: &HeaderMap) -> Result<User, Refusal> {
    signed_in(state, headers)
        .await
        .ok_or((StatusCode::UNAUTHORIZED, "sign in first".into()))
}

pub(crate) fn refuse(e: AccountError) -> Refusal {
    let status = match e {
        AccountError::NotFound => StatusCode::NOT_FOUND,
        AccountError::TooManyPads(_) | AccountError::OverQuota(_) => {
            StatusCode::INSUFFICIENT_STORAGE
        }
        AccountError::TooManyNamed(_) | AccountError::TooManyNamings(..) => StatusCode::FORBIDDEN,
        AccountError::NameTaken(_) | AccountError::TooManyLinks(_) => StatusCode::CONFLICT,
        AccountError::BadName(_) | AccountError::NotALinkRole => StatusCode::BAD_REQUEST,
        // What went wrong inside is for the journal, not for whoever asked.
        AccountError::Db(_) => {
            tracing::error!(error = %e.message(), "the account store could not answer a request");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "the server could not do that just now — try again in a moment".into(),
            );
        }
    };
    (status, e.message())
}

/// What a room connection is told as it is closed for being reconsidered.
pub fn closed(reason: &str) -> Vec<u8> {
    ajar_proto::Frame::json(
        ajar_proto::Channel::Control,
        ajar_proto::TARGET_ALL,
        &ajar_proto::Control::Closed {
            reason: reason.into(),
        },
    )
    .map(|f| f.encode())
    .unwrap_or_default()
}

/// Everyone in a pad's room but its owner reconnects, and is let back in on
/// what they hold now. Called whenever who may do what to a pad changes.
fn reconsider(state: &AppState, name: &str, everyone: bool) {
    state
        .registry
        .evict_peers(name, everyone, closed("who can open this pad changed"));
}

// ------------------------------------------------------------- signing in

#[derive(Deserialize)]
struct Next {
    next: Option<String>,
}

async fn start(
    State(state): State<AppState>,
    Path(provider): Path<String>,
    Query(q): Query<Next>,
) -> Response {
    match state
        .auth
        .start(&provider, q.next.as_deref().unwrap_or("/dashboard"))
    {
        Some(started) => (
            StatusCode::SEE_OTHER,
            [
                (header::LOCATION, started.location),
                (
                    header::SET_COOKIE,
                    set_cookie(
                        &state,
                        sign_in_cookie_name(&state),
                        Some(&started.cookie),
                        crate::auth::SIGN_IN_SECS,
                    ),
                ),
            ],
        )
            .into_response(),
        None => (
            StatusCode::NOT_FOUND,
            format!("signing in with {provider} is not set up here"),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct Callback {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

async fn callback(
    State(state): State<AppState>,
    Path(provider): Path<String>,
    headers: HeaderMap,
    Query(q): Query<Callback>,
) -> Response {
    // Spent whatever happens next: a sign-in is one round trip.
    let spent = set_cookie(&state, sign_in_cookie_name(&state), None, 0);
    let started = cookie(&headers, sign_in_cookie_name(&state));
    // A sign-in that does not finish goes back where it started — the
    // dashboard, or the private pad it was begun from — with a short reason
    // the page puts into words. It used to end on a bare line of text with
    // no way back. Only the characters a reason is made of, so nothing from
    // the provider can break out of the address.
    let back = |why: &str| {
        let why: String = why
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
            .take(64)
            .collect();
        let next = crate::auth::next_of(started.as_deref()).unwrap_or_else(|| "/dashboard".into());
        let path = next
            .split(['?', '#'])
            .next()
            .unwrap_or("/dashboard")
            .to_string();
        (
            StatusCode::SEE_OTHER,
            [
                (header::SET_COOKIE, spent.clone()),
                (header::LOCATION, format!("{path}?signin={why}")),
            ],
        )
            .into_response()
    };
    let (Some(code), Some(nonce)) = (q.code, q.state) else {
        // Cancelled at the provider, or refused there.
        return back(q.error.as_deref().unwrap_or("no_code"));
    };
    let auth = state.auth.clone();
    let cookie_value = started.clone();
    let finished = {
        let Some(_place) = state.auth.place().await else {
            tracing::warn!("a sign-in was turned away: too many being finished at once");
            return back("busy");
        };
        blocking(move || auth.finish(&provider, &code, &nonce, cookie_value.as_deref())).await
    };
    let (who, next) = match finished {
        Ok(done) => done,
        Err(why) => {
            tracing::warn!(reason = why.code, detail = %why.detail, "a sign-in did not finish");
            return back(why.code);
        }
    };
    let accounts = state.accounts.clone();
    let token = blocking(move || {
        let user = accounts.sign_in(who.provider, &who.id, who.email.as_deref(), &who.name)?;
        accounts.new_session(user.id)
    })
    .await;
    let token = match token {
        Ok(t) => t,
        Err(e) => {
            tracing::error!(error = %e.message(), "a sign-in could not be recorded");
            return back("store");
        }
    };
    // The sign-in this one takes the place of in this browser ends with it:
    // its cookie is about to be written over, and it was good for the rest of
    // its thirty days with nobody left holding it who could sign it out. The
    // cookie itself, not `session_token`: this request comes from the
    // provider's page, and is only here because this browser began it.
    if let Some(replaced) = cookie(&headers, cookie_name(&state)) {
        if let Err(e) = end_session(&state, replaced).await {
            tracing::warn!(error = %e.message(), "the sign-in another took the place of could not be ended");
        }
    }
    let session = set_cookie(
        &state,
        cookie_name(&state),
        Some(&token),
        crate::accounts::SESSION_SECS,
    );
    let mut response = (StatusCode::SEE_OTHER, [(header::LOCATION, next)]).into_response();
    for value in [session, spent] {
        if let Ok(v) = header::HeaderValue::from_str(&value) {
            response.headers_mut().append(header::SET_COOKIE, v);
        }
    }
    response
}

async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(r) = intended(&headers) {
        return r.into_response();
    }
    if let Some(token) = session_token(&state, &headers) {
        // The cookie is left as it was when this fails, and the page told:
        // cleared, it looked signed out while the sign-in went on working.
        if let Err(e) = end_session(&state, token).await {
            return refuse(e).into_response();
        }
    }
    let cleared = set_cookie(&state, cookie_name(&state), None, 0);
    (StatusCode::NO_CONTENT, [(header::SET_COOKIE, cleared)]).into_response()
}

/// End a sign-in, and close what it was owner in.
///
/// Ended first, and then the rooms this sign-in made someone owner in hear of
/// it, in every tab, rather than when their sockets next happen to drop. In
/// that order: a socket opened on this sign-in and still on its way into a
/// room asks whether it is live as the room takes it in
/// (`Registry::join_peer_checked`), so it is either refused or in the room
/// before it is looked for here. The other way round, one that came in
/// between the two was missed (audit B06).
async fn end_session(state: &AppState, token: String) -> Result<(), AccountError> {
    let key = crate::accounts::session_key(&token);
    let accounts = state.accounts.clone();
    blocking(move || accounts.end_session(&token)).await?;
    state.registry.evict_session(&key, closed("signed out"));
    Ok(())
}

/// Delete the signed-in account and every pad it owns, for everyone.
async fn delete_me(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(r) = intended(&headers) {
        return r.into_response();
    }
    let me = match require_user(&state, &headers).await {
        Ok(me) => me,
        Err(r) => return r.into_response(),
    };
    let accounts = state.accounts.clone();
    match blocking(move || accounts.delete_account(me.id)).await {
        Ok(live) => {
            for name in &live {
                reconsider(&state, name, true);
            }
            tracing::info!(pads = live.len(), "an account was deleted");
            take_files_out(&state, me.id, live).await;
            let cleared = set_cookie(&state, cookie_name(&state), None, 0);
            (StatusCode::NO_CONTENT, [(header::SET_COOKIE, cleared)]).into_response()
        }
        Err(e) => refuse(e).into_response(),
    }
}

/// Take the files of an account's deleted pads out of the store, once the
/// save that was being written to one of them is in. In a task of its own: a
/// page closed as soon as Delete was pressed does not leave them there.
async fn take_files_out(state: &AppState, account: i64, deleted: Vec<String>) {
    let state = state.clone();
    let _ = tokio::spawn(async move {
        let _turn = write_turn(&state, account).await;
        let (accounts, pads) = (state.accounts.clone(), state.pads.clone());
        blocking(move || {
            for name in &deleted {
                remove_files(&accounts, &pads, name);
            }
        })
        .await;
    })
    .await;
}

/// Take a deleted pad's files out of the store. The pad is deleted whether or
/// not this works — it opens for nobody — so a failure is for the journal,
/// and for [`tidy`] to put right.
fn remove_files(accounts: &crate::accounts::Accounts, pads: &crate::pad::Store, name: &str) {
    match pads.remove(name) {
        Ok(()) => {
            if let Err(e) = accounts.files_gone(name) {
                tracing::warn!(pad = %name, error = %e.message(), "could not note that a deleted pad's files are gone");
            }
        }
        Err(e) => {
            tracing::warn!(pad = %name, error = %e.message(), "a deleted pad's files are still in the store; tried again within the hour")
        }
    }
}

/// What the account store has to have done to it now and then, hourly from
/// `main`: files a deleted pad kept, and sign-ins that have run out. Blocking.
pub fn tidy(accounts: &crate::accounts::Accounts, pads: &crate::pad::Store) {
    match accounts.deleted_with_files() {
        Ok(names) => names.iter().for_each(|n| remove_files(accounts, pads, n)),
        Err(e) => {
            tracing::warn!(error = %e.message(), "could not look for files deleted pads left behind")
        }
    }
    if let Err(e) = accounts.forget_ended_sessions() {
        tracing::warn!(error = %e.message(), "could not forget the sign-ins that have run out");
    }
}

#[derive(Serialize)]
struct Me {
    user: Option<User>,
    /// Who you can sign in with here; empty when sign-in is not set up.
    providers: Vec<&'static str>,
    /// The plan this person is on: free unless a payment or the relay's
    /// configuration puts them on the paid one.
    plan: crate::plan::Plan,
    /// Until when their payments hold them on the paid plan, if they have
    /// paid — past, once it has run out.
    paid_until: Option<i64>,
    /// Whether the paid plan can be bought here (billing.rs).
    billing: bool,
    /// What their account may hold, on that plan, for the dashboard to show against.
    limits: crate::accounts::Limits,
    /// Whether this person may open /admin.
    admin: bool,
}

async fn me(State(state): State<AppState>, headers: HeaderMap) -> Json<Me> {
    let (user, standing, provider_id) = as_caller(&state, &headers, |accounts, user| {
        let standing = user
            .as_ref()
            .map(|u| accounts.standing(u.id))
            .unwrap_or_default();
        let provider_id = user.as_ref().and_then(|u| accounts.provider_id(u.id));
        (user, standing, provider_id)
    })
    .await;
    let admin = user.as_ref().is_some_and(|u| {
        state
            .auth
            .is_admin(&u.provider, provider_id.as_deref(), u.email.as_deref())
    });
    Json(Me {
        user,
        providers: state.auth.offered(),
        plan: standing.plan,
        paid_until: standing.paid_until,
        billing: state.billing.available(),
        limits: state.accounts.limits_of(standing.plan),
        admin,
    })
}

// ------------------------------------------------------------- the dashboard

async fn my_pads(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<PadInfo>>, Refusal> {
    let me = require_user(&state, &headers).await?;
    let accounts = state.accounts.clone();
    blocking(move || accounts.pads_of(me.id))
        .await
        .map(Json)
        .map_err(refuse)
}

/// One pad, for its share dialog.
async fn one_pad(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Json<PadInfo>, Refusal> {
    let me = require_user(&state, &headers).await?;
    let accounts = state.accounts.clone();
    blocking(move || accounts.pad_of(me.id, &name))
        .await
        .map(Json)
        .map_err(refuse)
}

/// What a new pad may be asked for with: a name of the owner's choosing.
/// None, or no body at all, is three minted words, as before.
#[derive(Deserialize, Default)]
struct NewPad {
    name: Option<String>,
}

async fn create_pad(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<(StatusCode, Json<PadInfo>), Refusal> {
    intended(&headers)?;
    let me = require_user(&state, &headers).await?;
    let asked: NewPad = if body.is_empty() {
        NewPad::default()
    } else {
        serde_json::from_slice(&body).map_err(|_| {
            (
                StatusCode::BAD_REQUEST,
                "a new pad is asked for with {\"name\": …} or nothing".to_string(),
            )
        })?
    };
    let wanted = asked
        .name
        .map(|n| n.trim().to_ascii_lowercase())
        .filter(|n| !n.is_empty());
    // Alone, for a name somebody might be saving to this moment as an open
    // pad: their files would be this account's (`AppState::claims`). Three
    // minted words are nobody's address yet.
    let _alone = match &wanted {
        Some(_) => Some(state.claims.clone().write_owned().await),
        None => None,
    };
    // A name an agent's session is open under is taken too: the pad would be
    // made, and its own people refused its room for as long as that lasted.
    // Asked here and not in `taken`, which runs holding the account store: a
    // socket joining a room holds the room while it asks the store.
    let hosted = wanted.as_deref().is_some_and(|n| state.registry.hosted(n));
    let (accounts, pads) = (state.accounts.clone(), state.pads.clone());
    let pad = blocking(move || {
        // Taken, when the store cannot say: a pad made over an anonymous one
        // would hand somebody else's files to this account.
        let taken = |name: &str| hosted || pads.exists(name).unwrap_or(true);
        let pad = accounts.create_pad(me.id, &taken, wanted.as_deref())?;
        // A name is free once its pad has lapsed, and the pad's files are
        // there until the hourly sweep. Pinned over them, they came back: the
        // new owner's pad opened with a stranger's files in it.
        pads.expire_if_lapsed(&pad.name);
        pads.pin(&pad.name);
        Ok(pad)
    })
    .await
    .map_err(refuse)?;
    // Whoever has been sitting at this address came in when it was nobody's,
    // as an editor. They come back as what they are in somebody's pad.
    reconsider(&state, &pad.name, true);
    Ok((StatusCode::CREATED, Json(pad)))
}

#[derive(Serialize)]
struct NameAnswer {
    free: bool,
    /// Why not, in words, when it is not.
    why: Option<String>,
}

/// Whether a name could be one of this person's pads, asked while they type
/// it: the same rules as making it, answered without making anything.
async fn name_free(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Json<NameAnswer>, Refusal> {
    require_user(&state, &headers).await?;
    let (accounts, pads) = (state.accounts.clone(), state.pads.clone());
    let name = name.trim().to_ascii_lowercase();
    let hosted = state.registry.hosted(&name);
    let answer = blocking(move || {
        let taken = |n: &str| hosted || pads.exists(n).unwrap_or(true);
        accounts.name_free(&name, &taken)
    })
    .await;
    Ok(Json(match answer {
        Ok(()) => NameAnswer {
            free: true,
            why: None,
        },
        Err(e @ AccountError::Db(_)) => return Err(refuse(e)),
        Err(e) => NameAnswer {
            free: false,
            why: Some(e.message()),
        },
    }))
}

#[derive(Deserialize)]
struct Settings {
    /// Either, or both: one alone leaves the other as it is stored.
    view: Option<View>,
    edit: Option<Edit>,
}

async fn set_access(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    Json(settings): Json<Settings>,
) -> Result<Json<PadInfo>, Refusal> {
    intended(&headers)?;
    let me = require_user(&state, &headers).await?;
    let accounts = state.accounts.clone();
    let pad_name = name.clone();
    let pad = blocking(move || {
        accounts.change_access(me.id, &pad_name, settings.view, settings.edit)?;
        accounts.pad_of(me.id, &pad_name)
    })
    .await
    .map_err(refuse)?;
    reconsider(&state, &name, false);
    drop(write_turn(&state, me.id).await);
    Ok(Json(pad))
}

async fn delete_pad(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<StatusCode, Refusal> {
    intended(&headers)?;
    let me = require_user(&state, &headers).await?;
    let accounts = state.accounts.clone();
    let pad_name = name.clone();
    blocking(move || accounts.delete_pad(me.id, &pad_name))
        .await
        .map_err(refuse)?;
    reconsider(&state, &name, true);
    take_files_out(&state, me.id, vec![name]).await;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct NewLink {
    role: Role,
    /// Revoke every other link of this kind in the same step: Reset.
    #[serde(default)]
    replace: bool,
}

async fn new_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    Json(body): Json<NewLink>,
) -> Result<(StatusCode, Json<crate::accounts::Link>), Refusal> {
    intended(&headers)?;
    let me = require_user(&state, &headers).await?;
    let accounts = state.accounts.clone();
    let pad_name = name.clone();
    let link = blocking(move || {
        if body.replace {
            accounts.replace_link(me.id, &pad_name, body.role)
        } else {
            accounts.new_link(me.id, &pad_name, body.role)
        }
    })
    .await
    .map_err(refuse)?;
    // Whoever came in on a link that has just stopped working leaves now.
    if body.replace {
        reconsider(&state, &name, false);
        drop(write_turn(&state, me.id).await);
    }
    Ok((StatusCode::CREATED, Json(link)))
}

async fn revoke_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((name, id)): Path<(String, i64)>,
) -> Result<StatusCode, Refusal> {
    intended(&headers)?;
    let me = require_user(&state, &headers).await?;
    let accounts = state.accounts.clone();
    let pad_name = name.clone();
    blocking(move || accounts.revoke_link(me.id, &pad_name, id))
        .await
        .map_err(refuse)?;
    reconsider(&state, &name, false);
    drop(write_turn(&state, me.id).await);
    Ok(StatusCode::NO_CONTENT)
}

/// The access a pad's page is told about, alongside its files.
#[derive(Serialize)]
pub struct AccessView {
    pub role: Role,
    /// What the link the page presented grants on its own; absent when it
    /// presented none, or one that no longer works.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<Role>,
    /// Whether the pad belongs to an account at all.
    pub account: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<View>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edit: Option<Edit>,
}

impl From<&Access> for AccessView {
    fn from(a: &Access) -> Self {
        AccessView {
            role: a.role,
            link: a.link_role,
            account: a.owner.is_some(),
            view: a.view,
            edit: a.edit,
        }
    }
}
