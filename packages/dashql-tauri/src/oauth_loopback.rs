//! The redirect of an OAuth flow on a loopback address, `oauthLoopback` of the bridge (docs/wip/tauri_migration.md,
//! phase 2), like packages/dashql-native/src/oauth_loopback.ts. Trino's OAuth sends the browser of the system back to
//! `http://localhost:<port>/<path>`: a one-shot server on that port takes the redirect, answers with a page that says
//! how it went, and hands the code, the state or the error to the page. Plain HTTP, like Electron's, it only receives
//! a redirect.

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::Full;
use hyper::{Request, Response, StatusCode};
use serde_json::{Map, Value};
use tokio::sync::{oneshot, watch};

/// How long a server waits for the redirect, `DEFAULT_TIMEOUT_MS` of Electron
pub const TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// What the redirect carried, `DashQLOAuthLoopbackResult` of packages/dashql-app/types/host.d.ts
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LoopbackResult {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
    pub error_description: Option<String>,
}

impl LoopbackResult {
    /// The parameters of the query of a redirect. Without a code and without an error it is `missing_code`
    pub fn from_query(query: &str) -> LoopbackResult {
        let mut result = LoopbackResult::default();
        for (name, value) in url::form_urlencoded::parse(query.as_bytes()) {
            let slot = match name.as_ref() {
                "code" => &mut result.code,
                "state" => &mut result.state,
                "error" => &mut result.error,
                "error_description" => &mut result.error_description,
                _ => continue,
            };
            // The first one counts, like URLSearchParams.get
            if slot.is_none() {
                *slot = Some(value.into_owned());
            }
        }
        if result.error.is_none() && result.code.is_none() {
            result.error = Some("missing_code".into());
        }
        result
    }

    pub fn to_json(&self) -> Value {
        let mut object = Map::new();
        for (key, value) in [
            ("code", &self.code),
            ("state", &self.state),
            ("error", &self.error),
            ("errorDescription", &self.error_description),
        ] {
            if let Some(value) = value {
                object.insert(key.into(), Value::String(value.clone()));
            }
        }
        Value::Object(object)
    }
}

/// Where the server listens: the address and port of a callback url that points at this machine
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub address: SocketAddr,
    pub path: String,
}

/// `http://localhost:<port>/<path>`, `127.0.0.1` or `[::1]`, with an explicit port
pub fn parse_callback_url(value: &str) -> Result<Target, String> {
    let refused = || format!("OAuth callback url must look like http://localhost:<port>/<path>, got {value}");
    let url = url::Url::parse(value).map_err(|_| refused())?;
    let ip = match url.host_str() {
        Some("localhost" | "127.0.0.1") => IpAddr::V4(Ipv4Addr::LOCALHOST),
        Some("[::1]") => IpAddr::V6(Ipv6Addr::LOCALHOST),
        _ => return Err(refused()),
    };
    // url leaves out the default port, as `new URL` does: http://localhost:80/ has no explicit port either
    let (true, Some(port)) = (url.scheme() == "http", url.port()) else { return Err(refused()) };
    Ok(Target { address: SocketAddr::new(ip, port), path: url.path().to_string() })
}

fn escape_html(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' | '<' | '>' | '"' | '\'' => escaped.push_str(&format!("&#{};", c as u32)),
            c => escaped.push(c),
        }
    }
    escaped
}

/// The page that the browser shows after the redirect
pub fn render_page(result: &LoopbackResult) -> String {
    let (title, message) = match &result.error {
        None => ("Authentication Successful", "You can close this window and return to DashQL."),
        Some(error) => ("Authentication Failed", result.error_description.as_deref().unwrap_or(error)),
    };
    format!(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>{title}</title>\
         <style>body{{font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;background:hsl(210deg,12%,16%);color:#eee}}p{{opacity:.7}}</style>\
         </head><body><div><h1>{title}</h1><p>{}</p></div></body></html>",
        escape_html(message)
    )
}

type Outcome = Result<LoopbackResult, String>;

/// The end of a server: the first redirect, the timeout or the close
struct Finish {
    result: Mutex<Option<oneshot::Sender<Outcome>>>,
    stop: watch::Sender<bool>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Finish {
    fn finish(&self, outcome: Outcome) {
        if let Some(result) = lock(&self.result).take() {
            let _ = result.send(outcome);
        }
        let _ = self.stop.send(true);
    }
}

struct Loopback {
    finish: Arc<Finish>,
    result: Option<oneshot::Receiver<Outcome>>,
}

/// The servers of the flows that run, by the id that the page holds
#[derive(Default)]
pub struct Loopbacks {
    next: AtomicU64,
    servers: Mutex<HashMap<u64, Loopback>>,
}

impl Loopbacks {
    /// Listen on the address of the callback url, in the runtime of the caller. The id of the server
    pub async fn listen(&self, callback_url: &str, timeout: Duration) -> Result<u64, String> {
        let target = parse_callback_url(callback_url)?;
        let listener = tokio::net::TcpListener::bind(target.address).await.map_err(|error| {
            if error.kind() == std::io::ErrorKind::AddrInUse {
                format!("Port {} of the OAuth callback url is already in use", target.address.port())
            } else {
                error.to_string()
            }
        })?;
        let (result, receiver) = oneshot::channel();
        let (stop, stopped) = watch::channel(false);
        let finish = Arc::new(Finish { result: Mutex::new(Some(result)), stop });
        tokio::spawn(serve(listener, target.path, finish.clone(), stopped, timeout));
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        lock(&self.servers).insert(id, Loopback { finish, result: Some(receiver) });
        Ok(id)
    }

    /// The redirect of the server `id`, an error when it timed out or closed first
    pub async fn wait(&self, id: u64) -> Result<LoopbackResult, String> {
        let receiver = lock(&self.servers)
            .get_mut(&id)
            .and_then(|loopback| loopback.result.take())
            .ok_or("Unknown OAuth loopback server")?;
        let outcome = receiver.await.unwrap_or_else(|_| Err("OAuth callback server was closed".into()));
        lock(&self.servers).remove(&id);
        outcome
    }

    /// Stop the server `id`, a wait for it ends with an error if no redirect came
    pub fn close(&self, id: u64) {
        if let Some(loopback) = lock(&self.servers).remove(&id) {
            loopback.finish.finish(Err("OAuth callback server was closed".into()));
        }
    }
}

async fn serve(
    listener: tokio::net::TcpListener,
    path: String,
    finish: Arc<Finish>,
    mut stopped: watch::Receiver<bool>,
    timeout: Duration,
) {
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    let path = Arc::new(path);
    loop {
        let stream = tokio::select! {
            _ = &mut deadline => {
                finish.finish(Err("Timed out waiting for the OAuth callback".into()));
                return;
            }
            _ = stopped.wait_for(|stopped| *stopped) => return,
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => stream,
                Err(_) => continue,
            },
        };
        let (path, finish) = (path.clone(), finish.clone());
        // A connection ends after its answer, `Connection: close`. The listener closes when the loop ends
        tokio::spawn(async move {
            let service = hyper::service::service_fn(move |request: Request<hyper::body::Incoming>| {
                let (path, finish) = (path.clone(), finish.clone());
                async move { Ok::<_, Infallible>(respond(&path, &finish, &request)) }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .keep_alive(false)
                .serve_connection(hyper_util::rt::TokioIo::new(stream), service)
                .await;
        });
    }
}

fn respond<B>(path: &str, finish: &Finish, request: &Request<B>) -> Response<Full<Bytes>> {
    if request.uri().path() != path {
        let mut response = Response::new(Full::new(Bytes::new()));
        *response.status_mut() = StatusCode::NOT_FOUND;
        return response;
    }
    let result = LoopbackResult::from_query(request.uri().query().unwrap_or(""));
    let page = render_page(&result);
    finish.finish(Ok(result));
    let mut response = Response::new(Full::new(Bytes::from(page)));
    let headers = response.headers_mut();
    headers.insert(hyper::header::CONTENT_TYPE, hyper::header::HeaderValue::from_static("text/html; charset=utf-8"));
    headers.insert(hyper::header::CONNECTION, hyper::header::HeaderValue::from_static("close"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().expect("a runtime")
    }

    /// A free port of the loopback
    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0").expect("a port").local_addr().expect("its address").port()
    }

    /// What the browser gets for `GET <target>`
    async fn get(port: u16, target: &str) -> String {
        let request = format!("GET {target} HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n");
        tokio::task::spawn_blocking(move || {
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).expect("the server listens");
            stream.write_all(request.as_bytes()).expect("the request");
            let mut response = String::new();
            stream.read_to_string(&mut response).expect("the response");
            response
        })
        .await
        .expect("the client")
    }

    #[test]
    fn only_http_urls_of_the_loopback_with_a_port() {
        let target = parse_callback_url("http://localhost:8080/oauth/callback").expect("accepted");
        assert_eq!(target.address, "127.0.0.1:8080".parse().unwrap());
        assert_eq!(target.path, "/oauth/callback");
        assert_eq!(parse_callback_url("http://[::1]:9000/").expect("accepted").address, "[::1]:9000".parse().unwrap());
        assert!(parse_callback_url("http://127.0.0.1:7/cb").is_ok());
        for refused in [
            "https://localhost:8080/cb",
            "http://example.com:8080/cb",
            "http://localhost/cb",
            "http://localhost:80/cb",
            "http://10.0.0.1:8080/cb",
            "not a url",
        ] {
            assert!(parse_callback_url(refused).is_err(), "{refused}");
        }
    }

    #[test]
    fn the_query_of_the_redirect() {
        assert_eq!(
            LoopbackResult::from_query("code=abc%2F1&state=s&code=later").to_json(),
            serde_json::json!({ "code": "abc/1", "state": "s" })
        );
        assert_eq!(
            LoopbackResult::from_query("error=access_denied&error_description=No+way").to_json(),
            serde_json::json!({ "error": "access_denied", "errorDescription": "No way" })
        );
        assert_eq!(
            LoopbackResult::from_query("state=s").to_json(),
            serde_json::json!({ "state": "s", "error": "missing_code" })
        );
    }

    #[test]
    fn the_page_escapes_the_error() {
        let page = render_page(&LoopbackResult::from_query("error=x&error_description=%3Cscript%3E"));
        assert!(page.contains("Authentication Failed"));
        assert!(page.contains("&#60;script&#62;"));
        assert!(!page.contains("<script>"));
        assert!(render_page(&LoopbackResult::from_query("code=c")).contains("Authentication Successful"));
    }

    #[test]
    fn the_redirect_resolves_the_wait() {
        runtime().block_on(async {
            let loopbacks = Loopbacks::default();
            let port = free_port();
            let id = loopbacks.listen(&format!("http://localhost:{port}/cb"), TIMEOUT).await.expect("listens");
            let other = get(port, "/favicon.ico").await;
            assert!(other.starts_with("HTTP/1.1 404"), "{other}");
            let page = get(port, "/cb?code=the-code&state=the-state").await;
            assert!(page.starts_with("HTTP/1.1 200"), "{page}");
            assert!(page.contains("Authentication Successful"));
            let result = loopbacks.wait(id).await.expect("the redirect");
            assert_eq!(result.code.as_deref(), Some("the-code"));
            assert_eq!(result.state.as_deref(), Some("the-state"));
            // The server is gone, its id too
            assert_eq!(loopbacks.wait(id).await, Err("Unknown OAuth loopback server".into()));
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err(), "the port is still taken");
        });
    }

    #[test]
    fn errors_of_the_authorization_come_back() {
        runtime().block_on(async {
            let loopbacks = Loopbacks::default();
            let port = free_port();
            let id = loopbacks.listen(&format!("http://127.0.0.1:{port}/cb"), TIMEOUT).await.expect("listens");
            let page = get(port, "/cb?error=access_denied").await;
            assert!(page.contains("Authentication Failed"));
            assert_eq!(loopbacks.wait(id).await.expect("a result").error.as_deref(), Some("access_denied"));
        });
    }

    #[test]
    fn a_close_ends_the_wait() {
        runtime().block_on(async {
            let loopbacks = Arc::new(Loopbacks::default());
            let port = free_port();
            let id = loopbacks.listen(&format!("http://localhost:{port}/cb"), TIMEOUT).await.expect("listens");
            let waiting = {
                let loopbacks = loopbacks.clone();
                tokio::spawn(async move { loopbacks.wait(id).await })
            };
            tokio::time::sleep(Duration::from_millis(20)).await;
            loopbacks.close(id);
            assert_eq!(waiting.await.expect("the wait"), Err("OAuth callback server was closed".into()));
        });
    }

    #[test]
    fn a_server_times_out() {
        runtime().block_on(async {
            let loopbacks = Loopbacks::default();
            let port = free_port();
            let id = loopbacks
                .listen(&format!("http://localhost:{port}/cb"), Duration::from_millis(50))
                .await
                .expect("listens");
            assert_eq!(loopbacks.wait(id).await, Err("Timed out waiting for the OAuth callback".into()));
        });
    }

    #[test]
    fn a_taken_port_is_refused() {
        runtime().block_on(async {
            let taken = std::net::TcpListener::bind("127.0.0.1:0").expect("a port");
            let port = taken.local_addr().expect("its address").port();
            let loopbacks = Loopbacks::default();
            let error = loopbacks.listen(&format!("http://localhost:{port}/cb"), TIMEOUT).await.expect_err("refused");
            assert_eq!(error, format!("Port {port} of the OAuth callback url is already in use"));
        });
    }
}
