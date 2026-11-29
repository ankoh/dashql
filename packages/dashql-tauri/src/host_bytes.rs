//! The ops of `host` that carry bytes, over the loopback server instead of the IPC (docs/wip/tauri_migration.md,
//! "Measure IPC"; the numbers are in docs/reports/tauri_results.md). On macOS and iOS Tauri returns every result of an
//! invoke as a script that the web view evaluates, `runCallback(id, JSON.parse('...'))`: 32 MiB of a file came back in
//! 8 s. The page fetches `POST /__dashql/host` on its own origin instead, with the token of the launch that it got
//! through `host` (`host.bytes`), so only the page of the main window reaches the route, and no other local process.
//! The page of `pnpm dev` comes from Vite, another origin: the route answers it with CORS.
//!
//! Both bodies are a frame: the length of the JSON as a little-endian u32, the JSON, then the bytes. The request is
//! `{ "op", "args" }`, the answer `{ "ok": ... }` or `{ "error": "..." }`.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::header::{
    HeaderValue, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_MAX_AGE, CONTENT_TYPE, ORIGIN, VARY,
};
use hyper::{Request, Response, StatusCode};
use serde_json::{json, Value};

/// The path of the route on the origin of the app
pub const PATH: &str = "/__dashql/host";
/// The header with the token of the launch
pub const TOKEN_HEADER: &str = "x-dashql-host-token";
/// The largest request, a file that the page writes
pub const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024 * 1024 - 1;

/// What an op answers: its JSON and its bytes
pub type Answer = Result<(Value, Vec<u8>), String>;
/// Runs an op with its arguments and bytes, in the runtime of the app
pub type Handler = Arc<dyn Fn(String, Value, Vec<u8>) -> Pin<Box<dyn Future<Output = Answer> + Send>> + Send + Sync>;

/// The route of a launch: its token, the origins of the pages that may use it, and the ops behind it
#[derive(Clone)]
pub struct Route {
    pub token: String,
    pub origins: Vec<String>,
    pub handler: Handler,
}

/// A token of 32 random bytes, in hex
pub fn new_token() -> Result<String, String> {
    let mut token = [0u8; 32];
    rustls::crypto::ring::default_provider()
        .secure_random
        .fill(&mut token)
        .map_err(|_| "no random bytes for the token of the host".to_string())?;
    Ok(crate::server::hex(&token))
}

/// The frame of a body: the length of the JSON, the JSON, the bytes
pub fn encode(json: &Value, bytes: &[u8]) -> Vec<u8> {
    let json = json.to_string();
    let mut frame = Vec::with_capacity(4 + json.len() + bytes.len());
    frame.extend_from_slice(&(json.len() as u32).to_le_bytes());
    frame.extend_from_slice(json.as_bytes());
    frame.extend_from_slice(bytes);
    frame
}

/// The JSON and the bytes of a frame
pub fn decode(frame: &[u8]) -> Result<(Value, &[u8]), String> {
    let refused = || "Rejected host frame".to_string();
    let (length, rest) = frame.split_first_chunk::<4>().ok_or_else(refused)?;
    let length = u32::from_le_bytes(*length) as usize;
    if length > rest.len() {
        return Err(refused());
    }
    let (json, bytes) = rest.split_at(length);
    Ok((serde_json::from_slice(json).map_err(|_| refused())?, bytes))
}

/// Compare in constant time, the token is a secret
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

/// The origin of the request if it is one of the route
fn origin_of<'a, B>(route: &Route, request: &'a Request<B>) -> Option<&'a HeaderValue> {
    let origin = request.headers().get(ORIGIN)?;
    route.origins.iter().any(|allowed| allowed.as_bytes() == origin.as_bytes()).then_some(origin)
}

fn has_token<B>(route: &Route, request: &Request<B>) -> bool {
    request.headers().get(TOKEN_HEADER).is_some_and(|token| same(token.as_bytes(), route.token.as_bytes()))
}

fn answer(status: StatusCode, body: Vec<u8>, origin: Option<&HeaderValue>) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::from(body)));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
    headers.insert(VARY, HeaderValue::from_static("origin"));
    // The page of the app is on the origin of the route, the page of Vite isn't
    if let Some(origin) = origin.filter(|origin| origin.as_bytes() != crate::server::origin().as_bytes()) {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    }
    response
}

/// The preflight of a page of another origin, `pnpm dev`
fn preflight(origin: &HeaderValue) -> Response<Full<Bytes>> {
    let mut response = answer(StatusCode::NO_CONTENT, Vec::new(), Some(origin));
    let headers = response.headers_mut();
    headers.insert(ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("POST"));
    headers.insert(ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("content-type, x-dashql-host-token"));
    headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
    response
}

/// Answer a request of the route, the server adds the headers of every response
pub async fn respond<B>(route: &Route, request: Request<B>) -> Response<Full<Bytes>>
where
    B: hyper::body::Body,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let Some(allowed) = origin_of(route, &request).cloned() else {
        return answer(StatusCode::FORBIDDEN, b"Forbidden".to_vec(), None);
    };
    let origin = Some(&allowed);
    match *request.method() {
        hyper::Method::OPTIONS => return preflight(&allowed),
        hyper::Method::POST => {}
        _ => return answer(StatusCode::METHOD_NOT_ALLOWED, b"Method not allowed".to_vec(), origin),
    }
    if !has_token(route, &request) {
        return answer(StatusCode::FORBIDDEN, b"Forbidden".to_vec(), origin);
    }
    let body = match Limited::new(request.into_body(), MAX_REQUEST_BYTES).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return answer(StatusCode::PAYLOAD_TOO_LARGE, b"Request too large".to_vec(), origin),
    };
    let (call, bytes) = match decode(&body) {
        Ok(decoded) => decoded,
        Err(error) => return answer(StatusCode::BAD_REQUEST, error.into_bytes(), origin),
    };
    let Some(op) = call.get("op").and_then(Value::as_str) else {
        return answer(StatusCode::BAD_REQUEST, b"Rejected host frame".to_vec(), origin);
    };
    let args = call.get("args").cloned().unwrap_or(Value::Array(Vec::new()));
    let frame = match (route.handler)(op.to_string(), args, bytes.to_vec()).await {
        Ok((value, bytes)) => encode(&json!({ "ok": value }), &bytes),
        Err(error) => encode(&json!({ "error": error }), &[]),
    };
    answer(StatusCode::OK, frame, origin)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route() -> Route {
        let handler: Handler = Arc::new(|op, args, bytes| {
            Box::pin(async move {
                match op.as_str() {
                    "echo" => Ok((args, bytes)),
                    _ => Err(format!("unknown op {op}")),
                }
            })
        });
        let origins = vec![crate::server::origin().to_string(), "http://localhost:9002".to_string()];
        Route { token: "a".repeat(64), origins, handler }
    }

    fn request(token: &str, origin: &str, body: Vec<u8>) -> Request<Full<Bytes>> {
        Request::post(PATH)
            .header(TOKEN_HEADER, token)
            .header(ORIGIN, origin)
            .body(Full::new(Bytes::from(body)))
            .unwrap()
    }

    async fn body(response: Response<Full<Bytes>>) -> Vec<u8> {
        response.into_body().collect().await.unwrap().to_bytes().to_vec()
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().build().unwrap()
    }

    #[test]
    fn frames_both_ways() {
        let frame = encode(&json!({ "op": "x" }), &[0, 255]);
        let (json, bytes) = decode(&frame).unwrap();
        assert_eq!(json, json!({ "op": "x" }));
        assert_eq!(bytes, &[0, 255]);
        assert_eq!(decode(&encode(&json!(null), &[])).unwrap().1, &[] as &[u8]);
        for broken in [&[][..], &[1, 0], &[9, 0, 0, 0, b'{'], &[1, 0, 0, 0, b'{']] {
            assert!(decode(broken).is_err(), "{broken:?}");
        }
    }

    #[test]
    fn tokens_are_new_every_time() {
        let (a, b) = (new_token().unwrap(), new_token().unwrap());
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
    }

    #[test]
    fn an_op_with_its_bytes() {
        runtime().block_on(async {
            let frame = encode(&json!({ "op": "echo", "args": ["/a"] }), &[1, 2, 3]);
            let response = respond(&route(), request(&"a".repeat(64), crate::server::origin(), frame)).await;
            assert_eq!(response.status(), StatusCode::OK);
            let answer = body(response).await;
            let (json, bytes) = decode(&answer).unwrap();
            assert_eq!(json, json!({ "ok": ["/a"] }));
            assert_eq!(bytes, &[1, 2, 3]);

            let frame = encode(&json!({ "op": "other" }), &[]);
            let answer = body(respond(&route(), request(&"a".repeat(64), crate::server::origin(), frame)).await).await;
            assert_eq!(decode(&answer).unwrap().0, json!({ "error": "unknown op other" }));
        });
    }

    #[test]
    fn the_page_of_vite_gets_cors() {
        runtime().block_on(async {
            let vite = HeaderValue::from_static("http://localhost:9002");
            let options = Request::options(PATH).header(ORIGIN, vite.clone()).body(Full::new(Bytes::new())).unwrap();
            let response = respond(&route(), options).await;
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
            assert_eq!(response.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], vite);
            assert!(response.headers()[ACCESS_CONTROL_ALLOW_HEADERS].to_str().unwrap().contains(TOKEN_HEADER));

            let frame = encode(&json!({ "op": "echo" }), &[]);
            let response = respond(&route(), request(&"a".repeat(64), "http://localhost:9002", frame.clone())).await;
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], vite);
            // The page of the app needs no CORS
            let response = respond(&route(), request(&"a".repeat(64), crate::server::origin(), frame)).await;
            assert!(response.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
            let other = Request::options(PATH).header(ORIGIN, "http://localhost:9003").body(Full::new(Bytes::new()));
            assert_eq!(respond(&route(), other.unwrap()).await.status(), StatusCode::FORBIDDEN);
        });
    }

    #[test]
    fn only_the_page_with_the_token() {
        runtime().block_on(async {
            let frame = || encode(&json!({ "op": "echo" }), &[]);
            let status = |request| async { respond(&route(), request).await.status() };
            assert_eq!(status(request(&"b".repeat(64), crate::server::origin(), frame())).await, StatusCode::FORBIDDEN);
            assert_eq!(status(request("a", crate::server::origin(), frame())).await, StatusCode::FORBIDDEN);
            assert_eq!(status(request(&"a".repeat(64), "https://evil.example", frame())).await, StatusCode::FORBIDDEN);
            assert_eq!(status(request(&"a".repeat(64), "null", frame())).await, StatusCode::FORBIDDEN);
            let without_origin =
                Request::post(PATH).header(TOKEN_HEADER, "a".repeat(64)).body(Full::new(Bytes::from(frame()))).unwrap();
            assert_eq!(status(without_origin).await, StatusCode::FORBIDDEN);
            let get = Request::get(PATH).header(ORIGIN, crate::server::origin()).body(Full::new(Bytes::new())).unwrap();
            assert_eq!(status(get).await, StatusCode::METHOD_NOT_ALLOWED);
            assert_eq!(
                status(request(&"a".repeat(64), crate::server::origin(), vec![7, 0, 0, 0])).await,
                StatusCode::BAD_REQUEST
            );
        });
    }
}
