//! Solar Transcribe web server: the demo page, the API docs (HTML, llms.txt, OpenAPI) and an OpenAI-compatible
//! speech-to-text API.
//! Listens on loopback only; nginx on the proxy host is the single public entry.

mod auth;
mod stt;
mod util;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;

use util::{api_err, client_ip, json, log, Limiter};

const POST_PER_IP_PER_MIN: usize = 60;

pub struct App {
    pub auth: auth::Auth,
    pub limiter: Limiter,
    /// The server's own Upstage key (env UPSTAGE_API_KEY) that pays for the keyless demo; None turns the demo off.
    pub demo_key: Option<String>,
}

/// Security headers on every response, and a per-IP cap on writes. The API authenticates with a key header
/// (never cookies), so it needs no CSRF check; no CORS headers are sent, so other sites cannot call it from a browser.
async fn secure(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    let early = match *req.method() {
        Method::GET | Method::HEAD => None,
        Method::POST if req.uri().path().starts_with("/v1/") => {
            if app.limiter.allow(&format!("post:{}", client_ip(req.headers())), POST_PER_IP_PER_MIN, Duration::from_secs(60)) {
                None
            } else {
                Some(api_err(429, "rate_limit_exceeded", "slow down"))
            }
        }
        _ => Some((StatusCode::METHOD_NOT_ALLOWED, "method not allowed\n").into_response()),
    };
    let mut resp = match early {
        Some(r) => r,
        None => next.run(req).await,
    };
    let hs = resp.headers_mut();
    hs.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(
        "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self'; script-src 'self'; \
         object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"));
    hs.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    hs.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    hs.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    hs.insert("permissions-policy", HeaderValue::from_static("camera=(), microphone=(self), geolocation=()"));
    hs.insert(header::STRICT_TRANSPORT_SECURITY, HeaderValue::from_static("max-age=31536000"));
    hs.insert("x-robots-tag", HeaderValue::from_static("noindex, nofollow"));
    resp
}

fn asset(ctype: &'static str, body: &'static [u8]) -> Response {
    ([(header::CONTENT_TYPE, HeaderValue::from_static(ctype)), (header::CACHE_CONTROL, HeaderValue::from_static("no-cache"))], body).into_response()
}

const HTML: &str = "text/html; charset=utf-8";
const TEXT: &str = "text/plain; charset=utf-8";
const MD: &str = "text/markdown; charset=utf-8";
const JSON: &str = "application/json; charset=utf-8";
const JS: &str = "text/javascript; charset=utf-8";
const MP3: &str = "audio/mpeg";

/// Everything the site serves, compiled into the binary: (path, content type, bytes).
const ASSETS: &[(&str, &str, &[u8])] = &[
    ("/", HTML, include_bytes!("../static/index.html")),
    ("/docs", HTML, include_bytes!("../static/docs.html")),
    ("/llms.txt", MD, include_bytes!("../static/llms.txt")),
    ("/llms-full.txt", MD, include_bytes!("../static/llms-full.txt")),
    ("/openapi.json", JSON, include_bytes!("../static/openapi.json")),
    ("/robots.txt", TEXT, b"User-agent: *\nAllow: /\n"),
    ("/static/style.css", "text/css; charset=utf-8", include_bytes!("../static/style.css")),
    ("/static/site.js", JS, include_bytes!("../static/site.js")),
    ("/static/app.js", JS, include_bytes!("../static/app.js")),
    ("/static/favicon.svg", "image/svg+xml", include_bytes!("../static/favicon.svg")),
    ("/static/samples/samples.json", JSON, include_bytes!("../static/samples/samples.json")),
    ("/static/samples/lec1.mp3", MP3, include_bytes!("../static/samples/lec1.mp3")),
    ("/static/samples/lec2.mp3", MP3, include_bytes!("../static/samples/lec2.mp3")),
    ("/static/samples/lec3.mp3", MP3, include_bytes!("../static/samples/lec3.mp3")),
    ("/static/samples/lec4.mp3", MP3, include_bytes!("../static/samples/lec4.mp3")),
];

fn parse_args() -> (String, PathBuf) {
    let mut addr = "127.0.0.1:8630".to_string();
    let mut root = PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("transcribe");
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        let mut val = || it.next().unwrap_or_else(|| panic!("missing value for {a}"));
        match a.trim_start_matches('-') {
            "addr" => addr = val(),
            "root" => root = PathBuf::from(val()),
            "h" | "help" => {
                println!("usage: transcribe [-addr 127.0.0.1:8630] [-root ~/transcribe]");
                std::process::exit(0);
            }
            other => {
                eprintln!("unknown flag -{other}");
                std::process::exit(2);
            }
        }
    }
    (addr, root)
}

#[tokio::main]
async fn main() {
    let (addr, root) = parse_args();
    let demo_key = std::env::var("UPSTAGE_API_KEY").ok().map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
    let demo_on = demo_key.is_some();
    let app = Arc::new(App { auth: auth::Auth::load(&root), limiter: Limiter::default(), demo_key });

    // forget idle rate-limit windows and expired key-cache entries
    let sweeper = app.clone();
    tokio::spawn(async move {
        let mut t = tokio::time::interval(Duration::from_secs(600));
        loop {
            t.tick().await;
            sweeper.limiter.sweep(Duration::from_secs(24 * 3600)); // the demo quota is per day
            sweeper.auth.sweep();
        }
    });

    let mut router = Router::new();
    for &(path, ctype, body) in ASSETS {
        router = router.route(path, get(move || async move { asset(ctype, body) }));
    }
    let router = router
        .route("/health", get(|| async { json(&serde_json::json!({"ok": true})) }))
        .merge(stt::routes())
        .fallback(|| async { (StatusCode::NOT_FOUND, "404 page not found\n").into_response() })
        .layer(middleware::from_fn_with_state(app.clone(), secure))
        .with_state(app);

    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap_or_else(|e| panic!("listen {addr}: {e}"));
    log(format!("transcribe server on {addr} (root {}, demo {})", root.display(), if demo_on { "on" } else { "off" }));
    axum::serve(listener, router.into_make_service()).await.unwrap();
}
