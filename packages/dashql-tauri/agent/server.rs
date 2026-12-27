//! The server of the `dashql` commands of the agents, agent_server.ts of Electron: the commands that an agent runs post
//! their calls to it, and the app answers them with the workbook that the question runs on, see
//! docs/design/agent_integration.md. It listens on loopback with a token of its own per start of the app.
//!
//! `POST /v1/call` with `Authorization: Bearer <token>` and `{ workbookId, command, args?, input? }`. The answer is
//! NDJSON: lines `{ "out" }` and `{ "err" }`, then `{ "exit" }`. A command that goes away aborts its call.

use std::collections::HashSet;
use std::convert::Infallible;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll};

use bytes::Bytes;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Frame, Incoming};
use hyper::header::{HeaderValue, AUTHORIZATION, CACHE_CONTROL, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{json, Map, Value};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

/// The largest request, the text of a script that `edit` passes included
pub const MAX_CALL_BYTES: usize = 16 * 1024 * 1024;

/// A call that is too large is still read up to this size, so that its command gets the answer and not a broken pipe
const MAX_DRAINED_BYTES: usize = 4 * MAX_CALL_BYTES;

/// A call of a `dashql` command
#[derive(Clone, Debug, PartialEq)]
pub struct CallRequest {
    pub workbook_id: String,
    pub command: String,
    pub args: Map<String, Value>,
    pub input: Option<String>,
}

/// A part of the answer of a call: text for stdout or stderr, the exit code ends the call
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CallPart {
    pub out: Option<String>,
    pub err: Option<String>,
    pub exit: Option<i64>,
}

/// Who answers the calls
pub trait CallHandler: Send + Sync + 'static {
    /// Does a question run on the workbook? Only then its agent calls
    fn accepts(&self, workbook_id: &str) -> bool;
    /// Answer a call through its writer, the part with `exit` ends it. `CallWriter::aborted` tells when the command
    /// went away
    fn call(&self, request: CallRequest, writer: CallWriter);
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The workbooks with a call that runs, one call at a time per workbook
type Busy = Arc<Mutex<HashSet<String>>>;

/// The state of a call that its writers and the server share
struct CallState {
    workbook_id: String,
    busy: Busy,
    /// The part with the exit code was written
    exited: AtomicBool,
    /// The workbook was released, by the exit or when the command went away
    released: AtomicBool,
}

impl CallState {
    fn release(&self) {
        if !self.released.swap(true, Ordering::SeqCst) {
            lock(&self.busy).remove(&self.workbook_id);
        }
    }
}

/// Writes the parts of the answer of a call
#[derive(Clone)]
pub struct CallWriter {
    lines: mpsc::UnboundedSender<(Bytes, bool)>,
    state: Arc<CallState>,
}

impl CallWriter {
    /// Write a part, the one with `exit` ends the call. Parts after it are dropped
    pub fn write(&self, part: CallPart) {
        if self.state.exited.load(Ordering::SeqCst) {
            return;
        }
        let mut line = Map::new();
        if let Some(out) = part.out.filter(|out| !out.is_empty()) {
            line.insert("out".into(), Value::String(out));
        }
        if let Some(err) = part.err.filter(|err| !err.is_empty()) {
            line.insert("err".into(), Value::String(err));
        }
        if !line.is_empty() {
            let _ = self.lines.send((Bytes::from(format!("{}\n", Value::Object(line))), false));
        }
        if let Some(exit) = part.exit {
            if self.state.exited.swap(true, Ordering::SeqCst) {
                return;
            }
            let exit = if (0..=255).contains(&exit) { exit } else { 1 };
            self.state.release();
            let _ = self.lines.send((Bytes::from(format!("{}\n", json!({ "exit": exit }))), true));
        }
    }

    /// Resolves once the answer is gone: true if the command went away before the exit, e.g. on Ctrl-C
    pub async fn aborted(&self) -> bool {
        self.lines.closed().await;
        !self.state.exited.load(Ordering::SeqCst)
    }
}

/// The body of the answer of a call, it ends after the line with the exit code
struct CallBody {
    lines: mpsc::UnboundedReceiver<(Bytes, bool)>,
    done: bool,
}

impl Body for CallBody {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        if self.done {
            return Poll::Ready(None);
        }
        match self.lines.poll_recv(cx) {
            Poll::Ready(Some((line, last))) => {
                if last {
                    self.done = true;
                    self.lines.close();
                }
                Poll::Ready(Some(Ok(Frame::data(line))))
            }
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

type Answer = Response<BoxBody<Bytes, Infallible>>;

fn fail(status: StatusCode, message: &str) -> Answer {
    let mut response = Response::new(Full::new(Bytes::from(message.to_string())).boxed());
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    headers.insert(CONNECTION, HeaderValue::from_static("close"));
    response
}

/// The body of a request, None if it is larger than a call. It is read to its end up to MAX_DRAINED_BYTES, so that the
/// command gets the answer and not a reset. A body that broke off is None as well, no answer reaches its command.
async fn read_body(mut body: Incoming) -> Option<Vec<u8>> {
    let (mut data, mut size) = (Vec::new(), 0usize);
    while let Some(frame) = body.frame().await {
        let Ok(chunk) = frame.ok()?.into_data() else { continue };
        size += chunk.len();
        if size > MAX_DRAINED_BYTES {
            return None;
        }
        if size <= MAX_CALL_BYTES {
            data.extend_from_slice(&chunk);
        }
    }
    (size <= MAX_CALL_BYTES).then_some(data)
}

/// The call of a request body, or the error of a malformed one
pub fn parse_call(body: &[u8]) -> Result<CallRequest, &'static str> {
    let value: Value = serde_json::from_slice(body).map_err(|_| "The call is no JSON")?;
    let Value::Object(mut call) = value else { return Err("The call is no JSON object") };
    let workbook_id = match call.remove("workbookId") {
        Some(Value::String(id)) if !id.is_empty() => id,
        _ => return Err("The call names no workbook"),
    };
    let command = match call.remove("command") {
        Some(Value::String(command)) if is_command(&command) => command,
        _ => return Err("The call names no command"),
    };
    let args = match call.remove("args") {
        None => Map::new(),
        Some(Value::Object(args)) => args,
        Some(_) => return Err("The arguments of the call are no object"),
    };
    let input = match call.remove("input") {
        None | Some(Value::Null) => None,
        Some(Value::String(input)) => Some(input),
        Some(_) => return Err("The input of the call is no text"),
    };
    Ok(CallRequest { workbook_id, command, args, input })
}

/// A word like `run`, or a group and its command like `script edit`: `^[a-z][a-z-]*( [a-z][a-z-]*)?$`
fn is_command(command: &str) -> bool {
    let is_word = |word: &str| {
        word.starts_with(|c: char| c.is_ascii_lowercase()) && word.chars().all(|c| c.is_ascii_lowercase() || c == '-')
    };
    let (first, second) = command.split_once(' ').unwrap_or((command, "x"));
    is_word(first) && is_word(second)
}

/// Compare in constant time, the token is a secret
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

/// A token of 32 random bytes, in hex
fn new_token() -> std::io::Result<String> {
    use std::io::Read;
    let mut token = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut token)?;
    Ok(token.iter().map(|byte| format!("{byte:02x}")).collect())
}

struct Shared {
    token: String,
    handler: Arc<dyn CallHandler>,
    busy: Busy,
}

async fn respond(shared: Arc<Shared>, request: Request<Incoming>) -> Answer {
    // Every answer comes after the body was read: one before resets the connection while the command still sends
    let (head, body) = request.into_parts();
    let length = head.headers.get(CONTENT_LENGTH).and_then(|value| value.to_str().ok()?.parse::<u64>().ok());
    if length.is_some_and(|length| length > MAX_DRAINED_BYTES as u64) {
        return fail(StatusCode::PAYLOAD_TOO_LARGE, "The call is too large");
    }
    let body = read_body(body).await;
    if head.method != Method::POST || head.uri.path() != "/v1/call" {
        return fail(StatusCode::NOT_FOUND, "Not found");
    }
    let expected = format!("Bearer {}", shared.token);
    let authorized = head.headers.get(AUTHORIZATION).is_some_and(|value| same(value.as_bytes(), expected.as_bytes()));
    if !authorized {
        return fail(
            StatusCode::UNAUTHORIZED,
            "The token of the session is wrong, the app was restarted: ask the question again",
        );
    }
    let Some(body) = body else {
        return fail(StatusCode::PAYLOAD_TOO_LARGE, "The call is too large");
    };
    let call = match parse_call(&body) {
        Ok(call) => call,
        Err(message) => return fail(StatusCode::BAD_REQUEST, message),
    };
    if !shared.handler.accepts(&call.workbook_id) {
        return fail(StatusCode::CONFLICT, "DashQL runs no question on this workbook");
    }
    if !lock(&shared.busy).insert(call.workbook_id.clone()) {
        return fail(StatusCode::CONFLICT, "Another dashql command of this workbook still runs, run one at a time");
    }
    let (sender, lines) = mpsc::unbounded_channel();
    let state = Arc::new(CallState {
        workbook_id: call.workbook_id.clone(),
        busy: shared.busy.clone(),
        exited: AtomicBool::new(false),
        released: AtomicBool::new(false),
    });
    let writer = CallWriter { lines: sender, state: state.clone() };
    // The command went away before its call ended: the workbook is free again
    let watcher = writer.clone();
    tokio::spawn(async move {
        if watcher.aborted().await {
            watcher.state.release();
        }
    });
    shared.handler.call(call, writer);
    let mut response = Response::new(CallBody { lines, done: false }.boxed());
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/x-ndjson"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
}

/// The server, see AgentServer::start
pub struct AgentServer {
    pub url: String,
    pub token: String,
    accept: JoinHandle<()>,
}

impl AgentServer {
    /// Listen on a random port of 127.0.0.1 with a new token
    pub async fn start(handler: Arc<dyn CallHandler>) -> std::io::Result<AgentServer> {
        let token = new_token()?;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let url = format!("http://127.0.0.1:{}", listener.local_addr()?.port());
        let shared = Arc::new(Shared { token: token.clone(), handler, busy: Arc::default() });
        let accept = tokio::spawn(async move {
            // Dropped with the server, which ends the connections
            let mut connections = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { continue };
                        let shared = shared.clone();
                        connections.spawn(async move {
                            let service = hyper::service::service_fn(move |request| {
                                let shared = shared.clone();
                                async move { Ok::<_, Infallible>(respond(shared, request).await) }
                            });
                            let io = hyper_util::rt::TokioIo::new(stream);
                            let _ = hyper::server::conn::http1::Builder::new().serve_connection(io, service).await;
                        });
                    }
                    Some(_) = connections.join_next(), if !connections.is_empty() => {}
                }
            }
        });
        Ok(AgentServer { url, token, accept })
    }

    /// Stop listening and end the connections
    pub fn close(&self) {
        self.accept.abort();
    }
}

impl Drop for AgentServer {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_needs_a_workbook_and_a_command() {
        let parse = |value: Value| parse_call(value.to_string().as_bytes());
        assert_eq!(
            parse(json!({ "workbookId": "w", "command": "scripts" })),
            Ok(CallRequest { workbook_id: "w".into(), command: "scripts".into(), args: Map::new(), input: None })
        );
        assert_eq!(parse(json!({ "command": "scripts" })), Err("The call names no workbook"));
        assert_eq!(parse(json!({ "workbookId": "w", "command": "Bad Command" })), Err("The call names no command"));
        assert_eq!(
            parse(json!({ "workbookId": "w", "command": "x", "args": [] })),
            Err("The arguments of the call are no object")
        );
        assert_eq!(
            parse(json!({ "workbookId": "w", "command": "script edit", "input": 3 })),
            Err("The input of the call is no text")
        );
        assert_eq!(parse_call(b"not json"), Err("The call is no JSON"));
        assert_eq!(parse_call(b"[]"), Err("The call is no JSON object"));
        assert!(is_command("set-param"));
        assert!(is_command("script edit"));
        assert!(!is_command("script "));
        assert!(!is_command("script edit orders"));
        assert!(!is_command("-x"));
        assert!(!is_command(""));
    }

    #[test]
    fn tokens_are_random_hex() {
        let (a, b) = (new_token().unwrap(), new_token().unwrap());
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
        assert!(same(b"abc", b"abc"));
        assert!(!same(b"abc", b"abd"));
        assert!(!same(b"abc", b"ab"));
    }
}
