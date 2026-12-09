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

use axum::body::Bytes;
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
    name: &str,
) -> Result<(), (StatusCode, &'static str)> {
    if pad::check_name(name).is_err() {
        return Err((
            StatusCode::BAD_REQUEST,
            "a pad's name is 1 to 64 of a-z, 0-9 and -",
        ));
    }
    let access = crate::http_accounts::access(state, headers, name).await?;
    if access.deleted {
        return Err((StatusCode::GONE, "this pad was deleted by its owner"));
    }
    if access.role == accounts::Role::None {
        return Err((
            StatusCode::FORBIDDEN,
            "this pad is private: send its link's code as the header x-pad-code",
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
    if let Err(refused) = reader(&state, &headers, &name).await {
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
    let _held = match crate::admit_read(&state, &headers, peer).await {
        Ok(held) => held,
        Err(refused) => return refused.into_response(),
    };
    if let Err(refused) = reader(&state, &headers, &name).await {
        return refused.into_response();
    }
    let pads = state.pads.clone();
    let found = tokio::task::spawn_blocking(move || {
        pads.file(&name, &path)?
            .map(|(file, hash)| {
                let bytes = match file.encoding {
                    pad::Encoding::Utf8 => file.content.into_bytes(),
                    pad::Encoding::Base64 => base64::engine::general_purpose::STANDARD
                        .decode(file.content)
                        .map_err(|e| pad::Error::Io(format!("a stored file is not base64: {e}")))?,
                };
                Ok::<_, pad::Error>((bytes, file.encoding == pad::Encoding::Utf8, hash, file.seq))
            })
            .transpose()
    })
    .await;
    let (bytes, text, hash, seq) = match found {
        Ok(Ok(Some(found))) => found,
        Ok(Ok(None)) => return (StatusCode::NOT_FOUND, "no such file in this pad").into_response(),
        Ok(Err(e)) => return crate::refuse(e).into_response(),
        Err(_) => {
            return (StatusCode::INTERNAL_SERVER_ERROR, "reading the file failed").into_response()
        }
    };
    let mut response = bytes.into_response();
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
    if let Ok(tag) = HeaderValue::from_str(&format!("\"{hash}\"")) {
        h.insert(header::ETAG, tag);
    }
    if text {
        h.insert("x-pad-text", HeaderValue::from_static("1"));
    }
    h.insert("x-pad-seq", HeaderValue::from(seq));
    response
}

/// What `If-Match` names, without its quotes: the hash a write replaces.
fn if_match(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::IF_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim().trim_matches('"').to_string())
        .filter(|v| !v.is_empty() && v != "*")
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
    let _permit = crate::write_permit(&state, received.len()).await?;
    let bytes: &[u8] = &received.bytes;
    // The page's rule (`textOf`): UTF-8, and no NUL, which text does not
    // have and nearly every other format does.
    let text = (!bytes.contains(&0))
        .then(|| std::str::from_utf8(bytes).ok())
        .flatten();
    let (content, encoding, counted) = match text {
        Some(text) => (text.to_string(), pad::Encoding::Utf8, bytes.len()),
        None => {
            let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
            let counted = encoded.len();
            (encoded, pad::Encoding::Base64, counted)
        }
    };
    let writes = vec![pad::Write {
        path: path.clone(),
        content: Some(content),
        encoding,
        base: if_match(&headers),
        edits: None,
    }];
    let wrote = crate::store_writes(&state, &headers, peer, &name, writes).await?;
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
    reader(&state, &headers, &name)
        .await
        .map_err(|(code, why)| (code, why.to_string()))?;
    let (pads, pad, file) = (state.pads.clone(), name.clone(), path.clone());
    let there = tokio::task::spawn_blocking(move || {
        pads.entries(&pad)
            .map(|found| found.is_some_and(|(_, files)| files.iter().any(|f| f.path == file)))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "reading the pad failed".to_string(),
        )
    })?
    .map_err(crate::refuse)?;
    if !there {
        return Err((
            StatusCode::NOT_FOUND,
            "no such file in this pad".to_string(),
        ));
    }
    let writes = vec![pad::Write {
        path: path.clone(),
        content: None,
        encoding: pad::Encoding::Utf8,
        base: None,
        edits: None,
    }];
    let wrote = crate::store_writes(&state, &headers, peer, &name, writes).await?;
    tell_room(&state, &name, wrote.seq);
    Ok(Json(json!({ "path": path, "seq": wrote.seq, "removed": true })).into_response())
}
