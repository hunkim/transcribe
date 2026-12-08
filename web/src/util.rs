//! Request helpers: client IP behind the proxy chain, sliding-window rate limits, JSON and error responses.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Serialize;

/// client -> ALB (appends "ip:port") -> nginx (appends the ALB address) -> tunnel -> app.
/// Only nginx can reach us, so XFF[-2] is the client as seen by the ALB; strip the port.
pub fn client_ip(headers: &HeaderMap) -> String {
    let xff = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()).unwrap_or("");
    let parts: Vec<&str> = xff.split(',').map(str::trim).filter(|p| !p.is_empty()).collect();
    match parts.len() {
        0 => "127.0.0.1".to_string(), // direct loopback (no proxy in between)
        1 => norm_ip(parts[0]),
        n => norm_ip(parts[n - 2]),
    }
}

/// True when the request did not come through nginx (no X-Forwarded-For): loopback tooling only.
pub fn is_direct(headers: &HeaderMap) -> bool {
    headers.get("x-forwarded-for").is_none()
}

fn norm_ip(s: &str) -> String {
    if let Ok(ip) = s.parse::<IpAddr>() {
        return ip.to_string();
    }
    if let Ok(sa) = s.parse::<std::net::SocketAddr>() {
        return sa.ip().to_string(); // "1.2.3.4:5678" or "[::1]:5678"
    }
    "invalid".to_string()
}

/// Sliding-window counters keyed by e.g. "post:<ip>" or "key:<hash>". Swept periodically so the map
/// cannot grow without bound.
#[derive(Default)]
pub struct Limiter {
    windows: Mutex<HashMap<String, Vec<Instant>>>,
}

impl Limiter {
    pub fn allow(&self, key: &str, limit: usize, window: Duration) -> bool {
        let now = Instant::now();
        let mut w = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        let q = w.entry(key.to_string()).or_default();
        q.retain(|t| now.duration_since(*t) < window);
        if q.len() >= limit {
            return false;
        }
        q.push(now);
        true
    }

    /// Hits recorded for `key` within `window`, without adding one.
    pub fn count(&self, key: &str, window: Duration) -> usize {
        let now = Instant::now();
        let w = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        w.get(key).map_or(0, |q| q.iter().filter(|t| now.duration_since(**t) < window).count())
    }

    /// Drop entries with no hit in the last `max_window` (the longest window any caller uses).
    pub fn sweep(&self, max_window: Duration) {
        let now = Instant::now();
        let mut w = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        w.retain(|_, q| {
            q.retain(|t| now.duration_since(*t) < max_window);
            !q.is_empty()
        });
    }
}

pub fn json<T: Serialize>(v: &T) -> Response {
    let body = serde_json::to_vec(v).unwrap_or_else(|_| b"{}".to_vec());
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8")),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        body,
    )
        .into_response()
}

/// OpenAI-style error body: {"error": {"message", "type", "code"}}.
pub fn api_err(code: u16, kind: &str, msg: &str) -> Response {
    let mut r = json(&serde_json::json!({"error": {"message": msg, "type": kind, "code": kind}}));
    *r.status_mut() = StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    r
}

pub fn log(msg: impl AsRef<str>) {
    eprintln!("{} {}", chrono::Utc::now().format("%Y/%m/%d %H:%M:%S"), msg.as_ref());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_ip_strips_alb_port() {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", HeaderValue::from_static("9.9.9.9, 1.2.3.4:5678, 10.0.0.1"));
        assert_eq!(client_ip(&h), "1.2.3.4");
        assert!(!is_direct(&h));
        assert_eq!(client_ip(&HeaderMap::new()), "127.0.0.1");
    }

    #[test]
    fn limiter_blocks_over_limit() {
        let l = Limiter::default();
        assert!(l.allow("k", 2, Duration::from_secs(60)));
        assert!(l.allow("k", 2, Duration::from_secs(60)));
        assert!(!l.allow("k", 2, Duration::from_secs(60)));
    }
}
