//! A pad for a program: a file at a time, as its bytes.
//!
//! The pad's page reads and writes a pad as one JSON document
//! (`/api/pad/{name}`), which suits a page that holds all of it and is a
//! chore for anything else: to add a PDF a script had to base64 it into a
//! JSON list of writes, and to learn a pad's file names it had to download
//! every file. Agents do this now — make a pad, put a project in it, hand a
//! person the link — so the pad has routes shaped for them (9 December):
//!
//! - `POST /api/pads` — a name nobody has;
//! - `GET /api/pad/{name}/files` — what is in a pad, without its contents;
//! - `GET`, `PUT`, `DELETE /api/pad/{name}/files/{path}` — one file, raw;
//! - `GET /api/` — how to use all of it, as text (`docs/use/pad-api.md`).
//!
//! Nothing here is a new way in. A write goes through `store_writes`, the
//! page's own: the same access, the same limits and allowances. A read is
//! refused where the page's would be. What is new is that the relay tells
//! the pad's room when a program wrote, since a program has no page in the
//! room to do it: whoever has the pad open sees the file arrive.

use std::net::SocketAddr;

use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use serde_json::json;

use crate::{accounts, pad, AppState};

/// The most one file's body may be. Not text, it is stored as base64, a
/// third larger, and that has to fit what one write may be.
const MAX_FILE_BODY: usize = 24 * 1024 * 1024;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/pads", post(free_name))
        .route("/api/pad/{name}/files", get(list))
        .route(
            "/api/pad/{name}/files/{*path}",
            get(read).put(write).delete(remove),
        )
}

/// How to use the pad's API, for whoever asks at its root.
pub async fn guide() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
        include_str!("../../../docs/use/pad-api.md"),
    )
}

/// Tell everyone with the pad open that it changed, as a page that had
/// written would: they read it again, and take in what is new.
pub fn tell_room(state: &AppState, name: &str, seq: u64) {
    let payload = json!({ "t": "moved", "seq": seq }).to_string().into_bytes();
    let frame = ajar_proto::Frame::new(ajar_proto::Channel::Fs, 0, ajar_proto::TARGET_ALL, payload);
    state
        .registry
        .tell_peers(name, &Bytes::from(frame.encode()));
}

/// Who the caller is to a pad they mean to read, or why they may not.
async fn reader(
    state: &AppState,
    headers: &HeaderMap,
    peer: SocketAddr,
    name: &str,
) -> Result<(), (StatusCode, String)> {
    pad::check_name(name).map_err(crate::refuse)?;
    let caller = crate::caller_ip(headers, peer.ip(), state.trust_forwarded);
    let access = crate::look_up(state, headers, caller, name)
        .await
        .map_err(|(code, why)| (code, why.to_string()))?;
    if access.deleted {
        return Err((
            StatusCode::GONE,
            "this pad was deleted by its owner".to_string(),
        ));
    }
    if access.role == accounts::Role::None {
        return Err((
            StatusCode::FORBIDDEN,
            "this pad is private: send its link's code as the header x-pad-code".to_string(),
        ));
    }
    Ok(())
}

/// A name nobody has, and where its pad will be. Nothing is made: a pad is
/// there once it is written to, and until then the name is anybody's.
async fn free_name(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (pads, accounts) = (state.pads.clone(), state.accounts.clone());
    let found = crate::http_accounts::blocking(move || {
        for _ in 0..16 {
            let name = accounts::three_words();
            let taken = pads.exists(&name).unwrap_or(true)
                || accounts
                    .access(&name, None, None)
                    .map_or(true, |a| a.owner.is_some());
            if !taken {
                return Some(name);
            }
        }
        None
    })
    .await;
    let Some(name) = found else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "could not find a free name — try again",
        )
            .into_response();
    };
    // The address the caller used, which is the only one that is right for
    // them: the relay sits behind a front and binds localhost.
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .filter(|h| {
            h.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b))
        });
    let origin = host.map(|host| {
        let local =
            host.starts_with("127.") || host.starts_with("localhost") || host.starts_with('[');
        format!("{}://{host}", if local { "http" } else { "https" })
    });
    let at = |path: String| {
        origin
            .as_ref()
            .map_or(path.clone(), |o| format!("{o}{path}"))
    };
    Json(json!({
        "name": name,
        "url": at(format!("/{name}")),
        "files": at(format!("/api/pad/{name}/files")),
    }))
    .into_response()
}

/// What is in a pad: every file's path, size and hash, and none of their
/// contents.
async fn list(
    Path(name): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    let _held = match crate::admit_read(&state, &headers, peer).await {
        Ok(held) => held,
        Err(refused) => return refused.into_response(),
    };
    if let Err(refused) = reader(&state, &headers, peer, &name).await {
        return refused.into_response();
    }
    let pads = state.pads.clone();
    match tokio::task::spawn_blocking(move || pads.entries(&name)).await {
        Ok(Ok(Some((seq, files)))) => {
            Json(json!({ "exists": true, "seq": seq, "files": files })).into_response()
        }
        Ok(Ok(None)) => Json(json!({ "exists": false, "seq": 0, "files": [] })).into_response(),
        Ok(Err(e)) => crate::refuse(e).into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "reading the pad failed").into_response(),
    }
}

/// One file, as it is.
///
/// Never as a page. A pad's files are a stranger's, and this is the pad's
/// own origin: an HTML file served as HTML here would run with the page's
/// sign-in. Text goes out as plain text and the rest as bytes to keep, with
/// the browser told not to guess otherwise — what a person runs is shown on
/// the preview's origin, which has nothing to steal.
async fn read(
    Path((name, path)): Path<(String, String)>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    let held = match crate::admit_read(&state, &headers, peer).await {
        Ok(held) => held,
        Err(refused) => return refused.into_response(),
    };
    if let Err(refused) = reader(&state, &headers, peer, &name).await {
        return refused.into_response();
    }
    let pads = state.pads.clone();
    // The first piece with it, so that a file which cannot be read is said to
    // be, and a small one is done with here.
    let found = tokio::task::spawn_blocking(move || {
        let Some(mut file) = pads.open_file(&name, &path)? else {
            return Ok(None);
        };
        let first = file.next(crate::READ_CHUNK)?;
        Ok::<_, pad::Error>(Some((file, first)))
    })
    .await;
    let (file, first) = match found {
        Ok(Ok(Some(found))) => found,
        Ok(Ok(None)) => return (StatusCode::NOT_FOUND, "no such file in this pad").into_response(),
        Ok(Err(e)) => return crate::refuse(e).into_response(),
        Err(_) => {
            return (StatusCode::INTERNAL_SERVER_ERROR, "reading the file failed").into_response()
        }
    };
    let (text, hash, seq, length) = (
        file.encoding == pad::Encoding::Utf8,
        file.hash.clone(),
        file.seq,
        file.bytes,
    );
    let mut response = Body::from_stream(pieces(file, first, held)).into_response();
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(if text {
            "text/plain; charset=utf-8"
        } else {
            "application/octet-stream"
        }),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    if let Ok(tag) = HeaderValue::from_str(&format!("\"{hash}\"")) {
        h.insert(header::ETAG, tag);
    }
    if text {
        h.insert("x-pad-text", HeaderValue::from_static("1"));
    }
    h.insert("x-pad-seq", HeaderValue::from(seq));
    response
}

/// A file's bytes, `first` and then the rest, each piece read when the one
/// before it has been sent, so that a read costs a piece however big the file
/// and however slow its reader.
///
/// `held` — the address's read slot, and the permit — is kept until the last
/// piece has gone or the reader has: it went back when the handler returned,
/// before a byte was sent, and with the whole file in memory for each read
/// nothing bounded how many of those there were.
fn pieces(
    file: pad::OpenedFile,
    first: Vec<u8>,
    held: impl Send + 'static,
) -> impl futures_util::Stream<Item = std::io::Result<Bytes>> + Send {
    let left = file.bytes;
    futures_util::stream::try_unfold(
        (file, Some(first), left, held),
        |(mut file, first, left, held)| async move {
            if left == 0 {
                return Ok(None);
            }
            let (piece, file) = match first {
                Some(first) => (Ok(first), file),
                None => tokio::task::spawn_blocking(move || {
                    let piece = file.next(crate::READ_CHUNK);
                    (piece, file)
                })
                .await
                .map_err(std::io::Error::other)?,
            };
            let piece = piece.and_then(|piece| match piece.len() as u64 {
                n if n > 0 && n <= left => Ok(piece),
                _ => Err(pad::Error::Io(format!(
                    "blob {} is not the size the store says",
                    file.hash
                ))),
            });
            match piece {
                Ok(piece) => {
                    let left = left - piece.len() as u64;
                    Ok(Some((Bytes::from(piece), (file, None, left, held))))
                }
                // The answer has begun, so all its reader sees is that it
                // stopped short of the length it was told.
                Err(e) => {
                    let why = e.message();
                    tracing::error!(error = %why, "a file being sent could not be read to its end");
                    Err(std::io::Error::other(why))
                }
            }
        },
    )
}

/// What a request holds the file at `path` to being, as the store's `base`
/// (`pad::Write::base`): the hash `If-Match` names, any file at all for
/// `If-Match: *`, and none for `If-None-Match: *`.
///
/// A hash in quotes or bare, and weak or not: a front that compresses an
/// answer marks its `ETag` weak (`W/"…"`), and a program sending back the tag
/// it was given was told every time that the file had changed.
async fn held_to(
    state: &AppState,
    headers: &HeaderMap,
    name: &str,
    path: &str,
) -> Result<Option<String>, (StatusCode, String)> {
    let named = |header| -> Vec<String> {
        headers
            .get_all(header)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .map(|tag| {
                let tag = tag.trim();
                let tag = tag.strip_prefix("W/").unwrap_or(tag);
                tag.trim_matches('"').to_string()
            })
            .collect()
    };
    if named(header::IF_NONE_MATCH).iter().any(|tag| tag == "*") {
        return Ok(Some(String::new()));
    }
    let mut tags = named(header::IF_MATCH);
    if tags.iter().any(|tag| tag == pad::ANY) {
        return Ok(Some(pad::ANY.to_string()));
    }
    // A script whose variable was empty means to be held to something.
    if tags.iter().any(String::is_empty) {
        return Err((
            StatusCode::BAD_REQUEST,
            "If-Match is empty: it takes a file's hash, or * for any".to_string(),
        ));
    }
    if tags.len() > 1 {
        // Whichever of them the file is, and then exactly that one.
        let (pads, name, path) = (state.pads.clone(), name.to_string(), path.to_string());
        let stored = tokio::task::spawn_blocking(move || pads.hash_at(&name, &path))
            .await
            .map_err(|_| unread())?
            .map_err(crate::refuse)?;
        if let Some(stored) = stored.filter(|stored| tags.contains(stored)) {
            return Ok(Some(stored));
        }
    }
    Ok((!tags.is_empty()).then(|| tags.swap_remove(0)))
}

/// The store's answer to a file that is not what `held_to` said, in the
/// request's own words: the page's are about a page.
fn not_held((code, why): (StatusCode, String)) -> (StatusCode, String) {
    if code == StatusCode::CONFLICT {
        let why = "the file is not the one If-Match or If-None-Match asked for — read it again";
        return (code, why.to_string());
    }
    (code, why)
}

fn unread() -> (StatusCode, String) {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        "reading the pad failed".to_string(),
    )
}

/// The request's body as a file at `path`: text when it is text, and as it
/// is when it is not.
async fn write(
    Path((name, path)): Path<(String, String)>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    State(state): State<AppState>,
    body: axum::body::Body,
) -> Result<Response, (StatusCode, String)> {
    let received = crate::receive_bytes(&state, &headers, body, MAX_FILE_BODY).await?;
    let len = received.len();
    let base = held_to(&state, &headers, &name, &path).await?;
    let at = path.clone();
    let read = move || {
        let bytes: &[u8] = &received.bytes;
        // The page's rule (`textOf`): UTF-8, and no NUL, which text does not
        // have and nearly every other format does.
        let text = (!bytes.contains(&0))
            .then(|| std::str::from_utf8(bytes).ok())
            .flatten();
        let (content, encoding) = match text {
            Some(text) => (text.to_string(), pad::Encoding::Utf8),
            None => (
                base64::engine::general_purpose::STANDARD.encode(bytes),
                pad::Encoding::Base64,
            ),
        };
        let counted = content.len();
        let write = pad::Write {
            path: at,
            content: Some(content),
            encoding,
            base,
            edits: None,
        };
        Ok((vec![write], (received, encoding, counted)))
    };
    let (wrote, (_received, encoding, counted)) =
        crate::store_writes(&state, &headers, peer, &name, len, read)
            .await
            .map_err(not_held)?;
    tell_room(&state, &name, wrote.seq);
    Ok(Json(json!({
        "path": path,
        "seq": wrote.seq,
        "hash": wrote.hashes.get(&path),
        "bytes": counted,
        "text": encoding == pad::Encoding::Utf8,
    }))
    .into_response())
}

/// One file gone. Said when it was not there: a program that deletes the
/// wrong path should hear of it.
async fn remove(
    Path((name, path)): Path<(String, String)>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Result<Response, (StatusCode, String)> {
    reader(&state, &headers, peer, &name).await?;
    let (pads, pad, file) = (state.pads.clone(), name.clone(), path.clone());
    let there = tokio::task::spawn_blocking(move || pads.hash_at(&pad, &file))
        .await
        .map_err(|_| unread())?
        .map_err(crate::refuse)?;
    if there.is_none() {
        return Err((
            StatusCode::NOT_FOUND,
            "no such file in this pad".to_string(),
        ));
    }
    let write = pad::Write {
        path: path.clone(),
        content: None,
        encoding: pad::Encoding::Utf8,
        base: held_to(&state, &headers, &name, &path).await?,
        edits: None,
    };
    let (wrote, ()) =
        crate::store_writes(&state, &headers, peer, &name, 0, || Ok((vec![write], ())))
            .await
            .map_err(not_held)?;
    tell_room(&state, &name, wrote.seq);
    Ok(Json(json!({ "path": path, "seq": wrote.seq, "removed": true })).into_response())
}
