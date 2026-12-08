//! API-key auth. Callers send their Upstage API key as `Authorization: Bearer <key>`. A key is checked once
//! against api.upstage.ai (GET /v1/models) and the verdict is cached in memory by SHA-256; the key itself is
//! never stored or logged. The same key later pays for the Solar correction call.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::http::{header, HeaderMap};
use axum::response::Response;
use sha2::{Digest, Sha256};

use crate::util::{api_err, client_ip, is_direct, Limiter};

const UPSTAGE_VALIDATE_URL: &str = "https://api.upstage.ai/v1/models";
const KEY_REQ_PER_MIN: usize = 30;
const KEY_CHECKS_PER_IP_PER_HOUR: usize = 30;

pub struct Auth {
    client: reqwest::Client,
    valid: Mutex<HashMap<String, Instant>>, // key hash -> cached until
    bad: Mutex<HashMap<String, Instant>>,
    /// SHA-256 hashes (one per line in <root>/test_keys) accepted without asking Upstage, loopback only.
    test_keys: HashSet<String>,
}

/// An authenticated caller: `owner` is the key's hash (safe to log), `key` the raw key for the Solar call.
pub struct Caller {
    pub owner: String,
    pub key: String,
}

impl Auth {
    pub fn load(root: &Path) -> Auth {
        let test_keys = std::fs::read_to_string(root.join("test_keys"))
            .map(|s| s.split_whitespace().map(|l| l.to_lowercase()).collect())
            .unwrap_or_default();
        Auth {
            client: reqwest::Client::builder().timeout(Duration::from_secs(10)).build().unwrap(),
            valid: Mutex::default(),
            bad: Mutex::default(),
            test_keys,
        }
    }

    pub fn sweep(&self) {
        let now = Instant::now();
        self.valid.lock().unwrap_or_else(|e| e.into_inner()).retain(|_, t| *t > now);
        self.bad.lock().unwrap_or_else(|e| e.into_inner()).retain(|_, t| *t > now);
    }

    pub async fn check(&self, limiter: &Limiter, h: &HeaderMap) -> Result<Caller, Response> {
        let key = h
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|a| a.strip_prefix("Bearer "))
            .map(|k| k.trim().to_string())
            .unwrap_or_default();
        if key.is_empty() {
            return Err(api_err(401, "invalid_api_key", "Send your Upstage API key as Authorization: Bearer <key>."));
        }
        if !(16..=200).contains(&key.len()) || !key.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c)) {
            return Err(api_err(401, "invalid_api_key", "Invalid API key format."));
        }
        let hash = hex::encode(Sha256::digest(key.as_bytes()));
        let now = Instant::now();
        let cached = |m: &Mutex<HashMap<String, Instant>>| m.lock().unwrap_or_else(|e| e.into_inner()).get(&hash).is_some_and(|t| *t > now);
        if cached(&self.bad) {
            return Err(api_err(401, "invalid_api_key", "Invalid Upstage API key."));
        }
        let test = self.test_keys.contains(&hash) && is_direct(h);
        if !cached(&self.valid) && !test {
            // failed validations are capped per IP so this endpoint cannot be used to probe keys
            if !limiter.allow(&format!("keycheck:{}", client_ip(h)), KEY_CHECKS_PER_IP_PER_HOUR, Duration::from_secs(3600)) {
                return Err(api_err(429, "rate_limit_exceeded", "Too many key checks from this address."));
            }
            match self.client.get(UPSTAGE_VALIDATE_URL).bearer_auth(&key).send().await {
                Ok(r) if r.status().as_u16() == 200 => {
                    self.valid.lock().unwrap_or_else(|e| e.into_inner()).insert(hash.clone(), now + Duration::from_secs(6 * 3600));
                }
                Ok(r) if matches!(r.status().as_u16(), 401 | 403) => {
                    self.bad.lock().unwrap_or_else(|e| e.into_inner()).insert(hash.clone(), now + Duration::from_secs(600));
                    return Err(api_err(401, "invalid_api_key", "Invalid Upstage API key."));
                }
                _ => return Err(api_err(503, "auth_unavailable", "Could not verify the API key with Upstage right now. Try again shortly.")),
            }
        }
        if !limiter.allow(&format!("key:{hash}"), KEY_REQ_PER_MIN, Duration::from_secs(60)) {
            return Err(api_err(429, "rate_limit_exceeded", &format!("Rate limit: {KEY_REQ_PER_MIN} requests per minute per key.")));
        }
        Ok(Caller { owner: hash, key })
    }
}
