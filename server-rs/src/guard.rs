//! What is checked on every request before a route runs, how a body is read and how an answer looks (request-guard.js).
//!
//! The server listens on loopback only, but any page in any browser on this Mac can send requests to 127.0.0.1. So: the
//! Host and Origin must be this server's own, a request from another site is refused, /api/* needs the token the Mac app was
//! started with, and bodies have a size and depth limit.
use crate::error::{Result, http_error};
use crate::http::{Body, Request, Response};
use crate::js::{JsStr, Obj, Value, is_js_space, js_trim, json, uri};
use crate::node;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

const SESSION_COOKIE: &str = "trade_api_session";
const MB: usize = 1024 * 1024;
const MAX_JSON_DEPTH: usize = 64;
/// The Host and Origin a request may name, before the port.
const NAMES: [&str; 2] = ["127.0.0.1", "localhost"];

const JSON_ROUTES: [&str; 31] = [
    "/api/save", "/api/open-attachment-folder", "/api/delete-attachments", "/api/attachments", "/api/open-url", "/api/ai-settings",
    "/api/ai-chat", "/api/api-status", "/api/tracking-settings", "/api/order-notification", "/api/backup-settings",
    "/api/subscriptions/save", "/api/subscriptions/delete", "/api/subscriptions/rate", "/api/subscriptions/options",
    "/api/subscriptions/wallet", "/api/costs/save", "/api/costs/delete", "/api/costs/month", "/api/my-tasks/save", "/api/my-tasks/move",
    "/api/my-tasks/delete", "/api/my-tasks/reschedule", "/api/my-tasks/columns/save", "/api/my-tasks/columns/delete",
    "/api/my-tasks/categories/rename", "/api/export-file", "/api/backup-preview", "/api/restore-backup", "/api/check-attachments",
    "/api/ui-prefs",
];

pub fn respond(status: u16, body: impl Into<Vec<u8>>, content_type: &str) -> Response {
    let headers = [
        ("Cache-Control", "no-store"),
        ("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"),
        ("Cross-Origin-Opener-Policy", "same-origin"),
        ("Cross-Origin-Resource-Policy", "same-origin"),
        ("Permissions-Policy", "camera=(), microphone=(), geolocation=()"),
        ("Referrer-Policy", "no-referrer"),
        ("X-Content-Type-Options", "nosniff"),
        ("X-Frame-Options", "DENY"),
        ("Content-Type", content_type),
    ];
    Response { status, headers: headers.map(|(name, value)| (name, value.to_string())).to_vec(), body: body.into() }
}

pub fn respond_json(status: u16, body: &Obj) -> Response {
    respond(status, json::stringify_obj(body), "application/json; charset=utf-8")
}

fn body_limit(path: &str) -> usize {
    match path {
        "/api/attachments" => 96 * MB,
        "/api/save" => 16 * MB,
        // An export is indented JSON escaped once more, about 1.8 times the size of a save.
        "/api/export-file" => 64 * MB,
        _ => MB,
    }
}

/// The body as it came, within the limit of its route.
pub fn read_body(body: &mut Body, path: &str) -> Result<Vec<u8>> {
    body.read(body_limit(path))
}

/// The body as a JSON object. With `or_empty` a request without a body counts as `{}`.
pub fn read_json_body(body: &mut Body, path: &str, or_empty: bool) -> Result<Obj> {
    let text = JsStr::from_utf8_lossy(&read_body(body, path)?);
    if or_empty && text.trim().is_empty() {
        return Ok(Obj::new());
    }
    let parsed = json::parse_with_depth(&text).map_err(|_| http_error(400, "请求内容不是有效的 JSON"))?;
    let Value::Obj(object) = parsed.value else { return Err(http_error(400, "请求内容必须是 JSON 对象")) };
    if parsed.depth > MAX_JSON_DEPTH {
        return Err(http_error(400, format!("请求内容嵌套超过 {MAX_JSON_DEPTH} 层")));
    }
    Ok(object)
}

/// Compares in the same time wherever the two first differ.
fn secret_matches(candidate: &str, secret: &str) -> bool {
    let (candidate, secret) = (candidate.as_bytes(), secret.as_bytes());
    candidate.len() == secret.len() && std::hint::black_box(candidate.iter().zip(secret).fold(0, |sum, (a, b)| sum | (a ^ b))) == 0
}

/// A page of another site, or of another port on this Mac, is refused, e.g. an image whose address is /api/track?…, which
/// would use the person's DHL key. Programs send no such header.
pub fn check_fetch_site(request: &Request) -> Result<()> {
    match js_trim(request.header("sec-fetch-site")).to_ascii_lowercase().as_str() {
        "same-site" | "cross-site" => Err(http_error(403, "cross-site request rejected")),
        _ => Ok(()),
    }
}

pub fn check_json_content_type(request: &Request, path: &str) -> Result<()> {
    if request.method != "POST" || !JSON_ROUTES.contains(&path) {
        return Ok(());
    }
    let content_type = request.header("content-type").split(';').next().unwrap_or("");
    if !js_trim(content_type).eq_ignore_ascii_case("application/json") {
        return Err(http_error(415, "Content-Type must be application/json"));
    }
    Ok(())
}

pub struct Guard {
    port: u16,
    api_token: String,
    /// The value of the page's cookie. A cookie goes to every port of 127.0.0.1, so it is not the token but made from it, and
    /// it opens the page itself and the pictures under /attachments/, never /api/*. Made from the token and not at random:
    /// after the Mac app restarts the server with the same token the pictures of an open page still load.
    page_session: String,
}

impl Guard {
    pub fn new(port: u16, api_token: &str) -> Guard {
        let mut guard = Guard { port, api_token: api_token.into(), page_session: String::new() };
        guard.page_session = node::base64url(&guard.sign("ots-page-session-v1"));
        guard
    }

    pub fn token(&self) -> &str {
        &self.api_token
    }

    fn sign(&self, text: &str) -> Vec<u8> {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.api_token.as_bytes()).expect("a key of any length");
        mac.update(text.as_bytes());
        mac.finalize().into_bytes().to_vec()
    }

    pub fn token_matches(&self, candidate: &str) -> bool {
        secret_matches(candidate, &self.api_token)
    }

    pub fn is_authorized(&self, request: &Request) -> bool {
        self.token_matches(request_token(request))
    }

    pub fn has_page_session(&self, request: &Request) -> bool {
        secret_matches(&cookie(request.header("cookie"), SESSION_COOKIE), &self.page_session)
    }

    pub fn session_cookie(&self) -> String {
        format!("{SESSION_COOKIE}={}; HttpOnly; SameSite=Strict; Path=/", self.page_session)
    }

    pub fn check_host(&self, request: &Request) -> Result<()> {
        let host = request.header("host").to_ascii_lowercase();
        if NAMES.iter().any(|name| host == format!("{name}:{}", self.port)) { Ok(()) } else { Err(http_error(421, "unsupported host")) }
    }

    pub fn check_origin(&self, request: &Request) -> Result<()> {
        let origin = js_trim(request.header("origin")).to_ascii_lowercase();
        if origin.is_empty() || NAMES.iter().any(|name| origin == format!("http://{name}:{}", self.port)) {
            return Ok(());
        }
        Err(http_error(403, "cross-origin request rejected"))
    }

    /// The Mac app sends a random challenge to the server it started, and only a server that has the token can answer it:
    /// another program on the port cannot, and the app does not give it the token first.
    pub fn health_proof(&self, nonce: &str, challenge: &str) -> String {
        node::hex(&self.sign(&format!("ots-health-v1:{nonce}:{challenge}")))
    }
}

fn request_token(request: &Request) -> &str {
    let token = js_trim(request.header("x-trade-token"));
    if !token.is_empty() {
        return token;
    }
    let header = request.header("authorization");
    match header.split_at_checked(6) {
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("bearer") && rest.starts_with(is_js_space) => js_trim(rest),
        _ => "",
    }
}

/// The value of one cookie; what is not percent-encoded properly counts as none.
fn cookie(header: &str, name: &str) -> String {
    header
        .split(';')
        .filter_map(|item| item.split_once('='))
        .find(|(key, _)| js_trim(key) == name)
        .and_then(|(_, value)| uri::decode_component(js_trim(value)))
        .map(|value| value.to_string())
        .unwrap_or_default()
}
