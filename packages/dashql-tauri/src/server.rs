//! The loopback server of the app: `https://127.0.0.1:47823`, a certificate made at every launch, the files of the
//! bundle and nothing else (docs/design/tauri_origin.md).
//!
//! The server binds before any window exists, so a taken port ends the start. It answers `GET` and `HEAD` with files
//! of the bundle, with the paths checked like `resolveAppRequest` of `packages/dashql-native/src/app_protocol.ts`, and
//! with the headers of cross-origin isolation. Everything else goes through the `host` command.

use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};

use bytes::Bytes;
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::header::{HeaderValue, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, HOST};
use hyper::{Method, Request, Response, StatusCode};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use sha2::{Digest, Sha256};

/// The port of the origin, the one of the edition (src/edition.rs). It keys the storage of the app, so it never changes
pub fn port() -> u16 {
    crate::edition::Edition::current().port()
}

/// The origin of the app, `https://127.0.0.1:47823` (DashQL Dev on 47824)
pub fn origin() -> &'static str {
    static ORIGIN: LazyLock<String> = LazyLock::new(|| format!("https://{}", authority()));
    &ORIGIN
}

/// The `Host` header of requests to the origin
fn authority() -> &'static str {
    static AUTHORITY: LazyLock<String> = LazyLock::new(|| format!("127.0.0.1:{}", port()));
    &AUTHORITY
}

/// The Content Security Policy of the pages, the one of `APP_RESPONSE_HEADERS` in app_protocol.ts without `app:`
pub const CONTENT_SECURITY_POLICY: &str = concat!(
    "default-src 'self'; ",
    // The HyperDB worker reads mounted files with ranged fetches of their blob URLs
    "connect-src 'self' blob: data: dashql-native: http: https: ws: wss:; ",
    "font-src 'self' data:; ",
    "img-src 'self' data: blob: https:; ",
    "script-src 'self' 'wasm-unsafe-eval' blob:; ",
    "style-src 'self' 'unsafe-inline'; ",
    "worker-src 'self' blob:",
);

/// A self-signed certificate for `IP:127.0.0.1`, made in memory, with the SHA-256 of its DER as the pin
pub struct Certificate {
    pub der: CertificateDer<'static>,
    key: PrivatePkcs8KeyDer<'static>,
    pub sha256: [u8; 32],
}

impl Certificate {
    /// A new ECDSA P-256 key pair and a certificate for it. The key exists only in the memory of this process
    pub fn generate() -> Result<Certificate, rcgen::Error> {
        let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
        let mut params = rcgen::CertificateParams::new(Vec::<String>::new())?;
        params.subject_alt_names = vec![rcgen::SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST))];
        params.distinguished_name.push(rcgen::DnType::CommonName, "DashQL");
        let certificate = params.self_signed(&key)?;
        let der = certificate.der().clone();
        let sha256 = Sha256::digest(der.as_ref()).into();
        Ok(Certificate { der, key: PrivatePkcs8KeyDer::from(key.serialize_der()), sha256 })
    }

    /// The configuration of rustls that presents the certificate, with ring as the provider
    pub fn tls_config(&self) -> Result<Arc<rustls::ServerConfig>, rustls::Error> {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(vec![self.der.clone()], PrivateKeyDer::Pkcs8(self.key.clone_key()))?;
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Arc::new(config))
    }
}

/// Lowercase hex of a digest
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Bind `127.0.0.1:<port>` now. Rust's listener sets `SO_REUSEADDR`, a port in TIME_WAIT binds
pub fn bind(port: u16) -> std::io::Result<TcpListener> {
    let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

/// What the server counted, for the tests of the pin
#[derive(Default)]
pub struct ServerStats {
    /// Accepted TCP connections
    pub connections: AtomicU64,
    /// TLS handshakes that completed
    pub handshakes: AtomicU64,
    /// HTTP requests that were answered, a request needs a client that accepted the certificate
    pub requests: AtomicU64,
}

impl ServerStats {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "connections": self.connections.load(Ordering::SeqCst),
            "handshakes": self.handshakes.load(Ordering::SeqCst),
            "requests": self.requests.load(Ordering::SeqCst),
        })
    }
}

/// A running server. Dropping the handle doesn't stop it, `stop` does
pub struct ServerHandle {
    stop: tokio::sync::watch::Sender<bool>,
    pub stats: Arc<ServerStats>,
}

impl ServerHandle {
    /// Close the listener and every open connection, the port is free when the server thread ends
    pub fn stop(&self) {
        let _ = self.stop.send(true);
    }
}

/// Serve the files under `root` on the listener, on a thread of its own with a runtime of its own, and the ops with
/// bytes of `route` (src/host_bytes.rs)
pub fn serve(
    listener: TcpListener,
    tls: Arc<rustls::ServerConfig>,
    root: PathBuf,
    route: Option<crate::host_bytes::Route>,
) -> std::io::Result<(ServerHandle, std::thread::JoinHandle<()>)> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("dashql-loopback")
        .enable_all()
        .build()?;
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let stats = Arc::new(ServerStats::default());
    let handle = ServerHandle { stop, stats: stats.clone() };
    let root = Arc::new(root);
    let thread = std::thread::Builder::new().name("dashql-loopback".into()).spawn(move || {
        runtime.block_on(accept_loop(listener, tls, root, route, stats, stopped));
        // Ends the connection tasks, which hold the sockets
        runtime.shutdown_background();
    })?;
    Ok((handle, thread))
}

/// Resolves when `stop` was called. A dropped handle never stops the server
async fn until_stopped(mut stopped: tokio::sync::watch::Receiver<bool>) {
    if stopped.wait_for(|stopped| *stopped).await.is_err() {
        std::future::pending::<()>().await;
    }
}

async fn accept_loop(
    listener: TcpListener,
    tls: Arc<rustls::ServerConfig>,
    root: Arc<PathBuf>,
    route: Option<crate::host_bytes::Route>,
    stats: Arc<ServerStats>,
    stopped: tokio::sync::watch::Receiver<bool>,
) {
    let listener = match tokio::net::TcpListener::from_std(listener) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("[dashql] the loopback server can't listen: {error}");
            return;
        }
    };
    let acceptor = tokio_rustls::TlsAcceptor::from(tls);
    loop {
        let (stream, _) = tokio::select! {
            _ = until_stopped(stopped.clone()) => return,
            accepted = listener.accept() => match accepted {
                Ok(accepted) => accepted,
                Err(_) => continue,
            },
        };
        stats.connections.fetch_add(1, Ordering::SeqCst);
        let acceptor = acceptor.clone();
        let root = root.clone();
        let route = route.clone();
        let stats = stats.clone();
        let stopped = stopped.clone();
        tokio::spawn(async move {
            let connection = async {
                let Ok(stream) = acceptor.accept(stream).await else { return };
                stats.handshakes.fetch_add(1, Ordering::SeqCst);
                let service = hyper::service::service_fn(move |request| {
                    let root = root.clone();
                    let route = route.clone();
                    let stats = stats.clone();
                    async move {
                        stats.requests.fetch_add(1, Ordering::SeqCst);
                        Ok::<_, Infallible>(respond(&root, route.as_ref(), request).await)
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(hyper_util::rt::TokioIo::new(stream), service)
                    .await;
            };
            tokio::select! {
                _ = until_stopped(stopped) => {}
                _ = connection => {}
            }
        });
    }
}

/// The path of the file under `root` that a request path names, None for anything outside of it.
///
/// Like `resolveAppRequest`: the path is percent-decoded, NUL bytes and backslashes are refused, `/` is `index.html`,
/// and `..` may not leave the root. The check is lexical, the bundle of a Bazel run is a tree of symbolic links.
pub fn resolve_path(root: &Path, request_path: &str) -> Option<PathBuf> {
    let decoded = percent_encoding::percent_decode_str(request_path).decode_utf8().ok()?;
    if decoded.contains('\0') || decoded.contains('\\') {
        return None;
    }
    let relative = if decoded == "/" { "index.html" } else { decoded.trim_start_matches('/') };
    let mut resolved = root.to_path_buf();
    let mut depth = 0usize;
    for component in Path::new(relative).components() {
        match component {
            Component::Normal(name) => {
                resolved.push(name);
                depth += 1;
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if depth == 0 {
                    return None;
                }
                resolved.pop();
                depth -= 1;
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    (depth > 0).then_some(resolved)
}

/// A Wasm file that the bundle ships compressed with Brotli, `hyperdb-wasm.wasm.<hash>.br`
pub fn is_brotli_wasm(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase();
    let Some(stem) = name.strip_suffix(".br") else { return false };
    // .wasm.br or .wasm.<hash>.br
    stem.ends_with(".wasm")
        || stem.rsplit_once('.').is_some_and(|(rest, hash)| !hash.is_empty() && rest.ends_with(".wasm"))
}

/// The MIME type of a file of the bundle, as `MIME_TYPES` of app_protocol.ts
pub fn content_type(path: &Path) -> &'static str {
    if is_brotli_wasm(path) {
        return "application/wasm";
    }
    let extension = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match extension.as_str() {
        "css" => "text/css; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "ico" => "image/x-icon",
        "jpeg" | "jpg" => "image/jpeg",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "webmanifest" => "application/manifest+json",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

/// The headers of every response: isolation, the CSP, no sniffing, and no caching, so that a webview never uses files
/// of an earlier version after an update
fn with_headers(mut response: Response<Full<Bytes>>) -> Response<Full<Bytes>> {
    let headers = response.headers_mut();
    headers.insert("cross-origin-opener-policy", HeaderValue::from_static("same-origin"));
    headers.insert("cross-origin-embedder-policy", HeaderValue::from_static("require-corp"));
    headers.insert("cross-origin-resource-policy", HeaderValue::from_static("same-origin"));
    headers.insert("content-security-policy", HeaderValue::from_static(CONTENT_SECURITY_POLICY));
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn status(code: StatusCode, text: &'static str) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::from_static(text.as_bytes())));
    *response.status_mut() = code;
    response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    with_headers(response)
}

/// Is the request for the origin? Absolute-form targets and `Host` must name `127.0.0.1:47823`
fn is_for_origin<B>(request: &Request<B>) -> bool {
    if let Some(target) = request.uri().authority() {
        if target.as_str() != authority() {
            return false;
        }
    }
    request.headers().get(HOST).is_some_and(|host| host.as_bytes() == authority().as_bytes())
}

async fn respond(
    root: &Path,
    route: Option<&crate::host_bytes::Route>,
    request: Request<Incoming>,
) -> Response<Full<Bytes>> {
    if let (Some(route), crate::host_bytes::PATH) = (route, request.uri().path()) {
        if !is_for_origin(&request) {
            return status(StatusCode::MISDIRECTED_REQUEST, "Misdirected request");
        }
        return with_headers(crate::host_bytes::respond(route, request).await);
    }
    let head = match *request.method() {
        Method::GET => false,
        Method::HEAD => true,
        _ => return status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed"),
    };
    if !is_for_origin(&request) {
        return status(StatusCode::MISDIRECTED_REQUEST, "Misdirected request");
    }
    let Some(path) = resolve_path(root, request.uri().path()) else {
        return status(StatusCode::NOT_FOUND, "Not found");
    };
    let body = match tokio::fs::metadata(&path).await {
        Ok(metadata) if metadata.is_file() => {
            if head {
                Ok((Bytes::new(), metadata.len()))
            } else {
                tokio::fs::read(&path).await.map(|bytes| {
                    let length = bytes.len() as u64;
                    (Bytes::from(bytes), length)
                })
            }
        }
        Ok(_) => return status(StatusCode::NOT_FOUND, "Not found"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return status(StatusCode::NOT_FOUND, "Not found");
        }
        Err(error) => Err(error),
    };
    let (body, length) = match body {
        Ok(body) => body,
        Err(_) => return status(StatusCode::INTERNAL_SERVER_ERROR, "Internal error"),
    };
    let mut response = Response::new(Full::new(body));
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type(&path)));
    headers.insert(CONTENT_LENGTH, HeaderValue::from(length));
    // WebKit decompresses it, fetch and WebAssembly.instantiateStreaming see plain Wasm
    if is_brotli_wasm(&path) {
        headers.insert(CONTENT_ENCODING, HeaderValue::from_static("br"));
    }
    with_headers(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> PathBuf {
        PathBuf::from("/bundle")
    }

    #[test]
    fn detects_a_port_collision() {
        let listener = bind(0).unwrap();
        let port = listener.local_addr().unwrap().port();
        let error = bind(port).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AddrInUse);
    }

    #[test]
    fn resolves_files_of_the_bundle() {
        assert_eq!(resolve_path(&root(), "/"), Some(PathBuf::from("/bundle/index.html")));
        assert_eq!(resolve_path(&root(), "/index.html"), Some(PathBuf::from("/bundle/index.html")));
        assert_eq!(resolve_path(&root(), "/static/js/a.js"), Some(PathBuf::from("/bundle/static/js/a.js")));
        assert_eq!(resolve_path(&root(), "//static//js/./a.js"), Some(PathBuf::from("/bundle/static/js/a.js")));
        assert_eq!(resolve_path(&root(), "/static/../index.html"), Some(PathBuf::from("/bundle/index.html")));
        assert_eq!(resolve_path(&root(), "/static/my%20file.js"), Some(PathBuf::from("/bundle/static/my file.js")));
    }

    #[test]
    fn refuses_paths_outside_of_the_bundle() {
        assert_eq!(resolve_path(&root(), "/../etc/passwd"), None);
        assert_eq!(resolve_path(&root(), "/static/../../etc/passwd"), None);
        assert_eq!(resolve_path(&root(), "/%2e%2e/etc/passwd"), None);
        assert_eq!(resolve_path(&root(), "/static/%2e%2e/%2e%2e/etc/passwd"), None);
        assert_eq!(resolve_path(&root(), "/a\\b"), None);
        assert_eq!(resolve_path(&root(), "/a%5c..%5c..%5cb"), None);
        assert_eq!(resolve_path(&root(), "/a%00.js"), None);
        assert_eq!(resolve_path(&root(), "/%ff"), None);
        // The root itself is no file
        assert_eq!(resolve_path(&root(), "//"), None);
        assert_eq!(resolve_path(&root(), "/static/.."), None);
    }

    #[test]
    fn knows_the_types_of_the_bundle() {
        assert_eq!(content_type(Path::new("a/index.html")), "text/html; charset=utf-8");
        assert_eq!(content_type(Path::new("a/b.JS")), "text/javascript; charset=utf-8");
        assert_eq!(content_type(Path::new("a/b.wasm")), "application/wasm");
        assert_eq!(content_type(Path::new("a/hyperdb-wasm.wasm.ydpLm6Xx.br")), "application/wasm");
        assert_eq!(content_type(Path::new("a/hyperdb-wasm.wasm.br")), "application/wasm");
        assert_eq!(content_type(Path::new("a/b.txt.br")), "application/octet-stream");
        assert_eq!(content_type(Path::new("a/NOTICE")), "application/octet-stream");
        assert!(is_brotli_wasm(Path::new("hyperdb-wasm.wasm.ydpLm6Xx.br")));
        assert!(!is_brotli_wasm(Path::new("hyperdb-wasm.wasm")));
        assert!(!is_brotli_wasm(Path::new("data.json.br")));
    }

    #[test]
    fn checks_the_authority() {
        let request = |host: &str| Request::builder().uri("/index.html").header(HOST, host).body(()).unwrap();
        assert!(is_for_origin(&request("127.0.0.1:47823")));
        assert!(!is_for_origin(&request("localhost:47823")));
        assert!(!is_for_origin(&request("127.0.0.1")));
        assert!(!is_for_origin(&request("evil.example:47823")));
        let absolute = Request::builder().uri("https://evil.example/").header(HOST, authority()).body(()).unwrap();
        assert!(!is_for_origin(&absolute));
        let missing = Request::builder().uri("/").body(()).unwrap();
        assert!(!is_for_origin(&missing));
    }

    #[test]
    fn makes_a_new_certificate_every_time() {
        let a = Certificate::generate().unwrap();
        let b = Certificate::generate().unwrap();
        assert_ne!(a.sha256, b.sha256);
        assert_eq!(Sha256::digest(a.der.as_ref()).as_slice(), a.sha256);
        assert!(a.tls_config().is_ok());
    }
}
