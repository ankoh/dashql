//! The native proxy, `nativeProxyRequest` of the bridge (docs/wip/tauri_migration.md, phase 2): the gRPC and the HTTP
//! streams of the page go through `route_proxy_request` of packages/dashql-native/proxy, called directly in the async
//! runtime of the app. Electron calls the same router through N-API in a utility process. The checks are those of
//! `validateNativeProxyRequest` of packages/dashql-native/src/native_proxy.ts. The bodies go over the bytes route of
//! src/host_bytes.rs, not as JSON.

use serde_json::{json, Value};

/// The largest body of a request, `MAX_REQUEST_BYTES` of Electron
const MAX_REQUEST_BYTES: usize = 64 * 1024 * 1024;
const MAX_HEADERS: usize = 128;
const MAX_HEADER_LENGTH: usize = 8192;
const METHODS: [&str; 4] = ["DELETE", "GET", "PATCH", "POST"];

/// `dashql-native://localhost/grpc/...` or `.../http/...`, without a port or credentials
fn check_url(value: &str) -> Result<(), String> {
    let refused = || "Rejected native proxy URL".to_string();
    let url = url::Url::parse(value).map_err(|_| refused())?;
    let route = url.path().starts_with("/grpc/") || url.path().starts_with("/http/");
    if url.scheme() != "dashql-native"
        || url.host_str() != Some("localhost")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !route
    {
        return Err(refused());
    }
    Ok(())
}

fn headers(value: Option<&Value>) -> Result<Vec<(String, String)>, String> {
    let refused = || "Rejected native proxy headers".to_string();
    let headers = value.and_then(Value::as_array).ok_or_else(refused)?;
    if headers.len() > MAX_HEADERS {
        return Err(refused());
    }
    headers
        .iter()
        .map(|header| match header.as_array().map(Vec::as_slice) {
            Some([Value::String(name), Value::String(value)])
                if name.len() <= MAX_HEADER_LENGTH && value.len() <= MAX_HEADER_LENGTH =>
            {
                Ok((name.clone(), value.clone()))
            }
            _ => Err(refused()),
        })
        .collect()
}

/// The request of the page, `{ method, url, headers: [[name, value]] }` and its body, checked
pub fn parse_request(request: &Value, body: Vec<u8>) -> Result<http::Request<Vec<u8>>, String> {
    let method = request.get("method").and_then(Value::as_str).unwrap_or_default();
    if !METHODS.contains(&method) {
        return Err("Rejected native proxy method".into());
    }
    let url = request.get("url").and_then(Value::as_str).ok_or("Rejected native proxy URL")?;
    check_url(url)?;
    if body.len() > MAX_REQUEST_BYTES {
        return Err(format!("Native proxy request body must not exceed {MAX_REQUEST_BYTES} bytes"));
    }
    let mut builder = http::Request::builder().method(method).uri(url);
    for (name, value) in headers(request.get("headers"))? {
        builder = builder.header(name, value);
    }
    builder.body(body).map_err(|error| format!("invalid proxy request: {error}"))
}

/// The answer for the page, `{ status, statusText, headers }` and the body. Headers that aren't ASCII are left out, as
/// the addon of Electron does
pub fn answer(response: http::Response<Vec<u8>>) -> (Value, Vec<u8>) {
    let headers: Vec<Value> = response
        .headers()
        .iter()
        .filter_map(|(name, value)| value.to_str().ok().map(|value| json!([name.as_str(), value])))
        .collect();
    let head = json!({
        "status": response.status().as_u16(),
        "statusText": response.status().canonical_reason().unwrap_or_default(),
        "headers": headers,
    });
    (head, response.into_body())
}

/// Route a request of the page through the proxy
pub async fn request(request: &Value, body: Vec<u8>) -> Result<(Value, Vec<u8>), String> {
    let request = parse_request(request, body)?;
    Ok(answer(dashql_native_proxy::route_proxy_request(request).await))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid() -> Value {
        json!({
            "method": "POST",
            "url": "dashql-native://localhost/http/streams",
            "headers": [["dashql-endpoint", "http://localhost:9"]],
        })
    }

    fn with(key: &str, value: Value) -> Value {
        let mut request = valid();
        request[key] = value;
        request
    }

    fn refusal(request: Value) -> String {
        parse_request(&request, Vec::new()).expect_err("refused")
    }

    #[test]
    fn a_valid_request() {
        let request = parse_request(&valid(), vec![1, 2, 3]).expect("accepted");
        assert_eq!(request.method(), "POST");
        assert_eq!(request.uri().path(), "/http/streams");
        assert_eq!(request.headers()["dashql-endpoint"], "http://localhost:9");
        assert_eq!(request.body(), &vec![1, 2, 3]);
    }

    #[test]
    fn the_checks_of_electron() {
        for method in ["PUT", "OPTIONS", "post", ""] {
            assert_eq!(refusal(with("method", json!(method))), "Rejected native proxy method");
        }
        for url in [
            "https://localhost/http/streams",
            "dashql-native://example.com/http/streams",
            "dashql-native://localhost:8080/http/streams",
            "dashql-native://user@localhost/http/streams",
            "dashql-native://localhost/other/streams",
            "dashql-native://localhost/httpx/streams",
            "not a url",
        ] {
            assert_eq!(refusal(with("url", json!(url))), "Rejected native proxy URL", "{url}");
        }
        assert!(parse_request(&with("url", json!("dashql-native://localhost/grpc/channels")), Vec::new()).is_ok());
        for headers in [json!([["a"]]), json!([["a", 1]]), json!("a"), json!([["a", "x".repeat(8193)]])] {
            assert_eq!(refusal(with("headers", headers)), "Rejected native proxy headers");
        }
        let many: Vec<Value> = (0..129).map(|i| json!([format!("h{i}"), "v"])).collect();
        assert_eq!(refusal(with("headers", json!(many))), "Rejected native proxy headers");
        let large = parse_request(&valid(), vec![0; MAX_REQUEST_BYTES + 1]).expect_err("refused");
        assert!(large.contains("must not exceed"), "{large}");
    }

    #[test]
    fn the_answer_for_the_page() {
        let mut response = http::Response::new(vec![0, 255]);
        *response.status_mut() = http::StatusCode::NOT_FOUND;
        response.headers_mut().insert("x-a", http::HeaderValue::from_static("b"));
        response.headers_mut().insert("x-binary", http::HeaderValue::from_bytes(&[0xff]).unwrap());
        assert_eq!(
            answer(response),
            (json!({ "status": 404, "statusText": "Not Found", "headers": [["x-a", "b"]] }), vec![0, 255])
        );
    }

    #[test]
    fn the_router_answers_unknown_routes() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
        // The streams of the HTTP proxy are started with a POST, not deleted
        let (head, body) = runtime.block_on(request(&with("method", json!("DELETE")), Vec::new())).expect("an answer");
        assert_eq!(head["status"], 404);
        assert!(String::from_utf8(body).unwrap().starts_with("cannot find handler"));
    }
}
