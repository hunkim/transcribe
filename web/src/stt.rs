//! Speech-to-text: an OpenAI-compatible `POST /v1/audio/transcriptions` (plus `GET /v1/models`).
//!
//! - The audio goes to the loopback ASR worker (worker/asr_worker.py, Cohere Transcribe 2), which returns
//!   time-stamped segments cut at pauses.
//! - Each segment is then corrected by Solar (`solar-mini-4-5`) with the preceding transcript as context, so
//!   misheard terms ("쉐프" -> "shape") are fixed from what the talk is about. The caller's own Upstage key pays
//!   for that call; `correction=false` skips it, and any failure falls back to the raw transcript.
//! - Output formats follow OpenAI: json, text, verbose_json, srt, vtt.
//! - `POST /v1/demo/transcriptions` is the same pipeline for the demo page only: no key from the visitor (the
//!   server's own Upstage key pays), a few requests per address per day, smaller files.

use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, FromRequest, Multipart, Request, State};
use axum::http::{header, HeaderMap, HeaderValue};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Semaphore;

use crate::util::{api_err, client_ip, json, log};
use crate::App;

const ASR_WORKER: &str = "http://127.0.0.1:8623";
const SOLAR_CHAT_URL: &str = "https://api.upstage.ai/v1/chat/completions";
const SOLAR_MODEL: &str = "solar-mini-4-5";
const MODEL_ID: &str = "solar-transcribe";
/// Model names the OpenAI SDKs send by default; all resolve to solar-transcribe so the SDKs work unchanged.
const MODEL_ALIASES: [&str; 4] = ["whisper-1", "gpt-4o-transcribe", "gpt-4o-mini-transcribe", "gpt-4o-transcribe-diarize"];
const LANGS: [&str; 14] = ["ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh"];
const MAX_UPLOAD_BYTES: usize = 25 << 20; // same cap as OpenAI
const INFLIGHT: usize = 3;
const CORRECT_PARALLEL: usize = 6;
const CONTEXT_CHARS: usize = 500;
const MAX_HINT_CHARS: usize = 1000;
/// Keyless demo (the demo page only): per address and in total per day, with smaller inputs than the API.
pub const DEMO_PER_DAY: usize = 10;
const DEMO_TOTAL_PER_DAY: usize = 500;
const DEMO_MAX_BYTES: usize = 10 << 20;
const DEMO_MAX_AUDIO_S: f64 = 600.0;
const DAY: Duration = Duration::from_secs(24 * 3600);
/// Live preview while the demo page records: recognition only (no Solar call, so no key is spent), short audio,
/// its own small concurrency so it never takes a slot from API callers.
const PARTIAL_MAX_BYTES: usize = 4 << 20;
const PARTIAL_PER_MIN: usize = 40;
const PARTIAL_PER_DAY: usize = 800;
const PARTIAL_INFLIGHT: usize = 2;

const CORRECT_SYSTEM: &str = "You fix speech-recognition errors in one segment of a transcript. You get optional hints \
(topic and correct spellings of terms), the previous context, and the segment. Replace only words the recognizer clearly got wrong: \
garbled technical terms, names, numbers, wrong homophones. When a word sounds like a term in the hints, spell it as the hints do, \
but never put a hint term in place of a word that does not sound like it, and never swap a word for its translation or a synonym \
(keep letters, symbols and variable names such as x, e, W as they are). \
This is a verbatim transcript of spontaneous speech: keep repetitions, false starts, self-corrections, fillers, word order, \
sentence endings and punctuation exactly as they are, even when the sentence is ungrammatical or confusing. \
Never rephrase, tidy up, summarize, translate, add or remove words. Most segments need no change or only one or two word swaps. \
If nothing is clearly wrong, return the segment unchanged. Output only the segment, nothing else.";

#[derive(Deserialize)]
struct WorkerSeg {
    start: f64,
    end: f64,
    text: String,
}

#[derive(Deserialize)]
struct WorkerOut {
    duration: f64,
    segments: Vec<WorkerSeg>,
}

struct Seg {
    start: f64,
    end: f64,
    raw: String,
    text: String,
}

fn worker() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).timeout(Duration::from_secs(600)).build().unwrap())
}

fn solar() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().timeout(Duration::from_secs(30)).build().unwrap())
}

fn inflight() -> &'static Semaphore {
    static S: OnceLock<Semaphore> = OnceLock::new();
    S.get_or_init(|| Semaphore::new(INFLIGHT))
}

fn partial_inflight() -> &'static Semaphore {
    static S: OnceLock<Semaphore> = OnceLock::new();
    S.get_or_init(|| Semaphore::new(PARTIAL_INFLIGHT))
}

/// True for a request made by this site's own page: browsers set Sec-Fetch-Site themselves, and another
/// site cannot send the custom header without CORS, which we never grant.
fn from_demo_page(h: &HeaderMap) -> bool {
    let hv = |n: &str| h.get(n).and_then(|v| v.to_str().ok()).unwrap_or("");
    hv("sec-fetch-site") == "same-origin" && hv("x-demo") == "1"
}

struct Form {
    file: Bytes,
    model: String,
    language: String,
    prompt: String,
    format: String,
    correction: bool,
}

async fn read_form(req: Request, max_bytes: usize) -> Result<Form, (u16, &'static str, String)> {
    let bad = |m: &str| (400, "invalid_request_error", m.to_string());
    let mut mp = Multipart::from_request(req, &()).await.map_err(|_| bad("expected multipart/form-data with a 'file' field"))?;
    let mut f = Form { file: Bytes::new(), model: String::new(), language: String::new(), prompt: String::new(), format: "json".into(), correction: true };
    while let Some(mut field) = mp.next_field().await.map_err(|_| bad("malformed multipart body"))? {
        let name = field.name().unwrap_or("").to_string();
        if name == "file" {
            let mut buf = Vec::new();
            while let Some(c) = field.chunk().await.map_err(|_| bad("upload was interrupted"))? {
                if buf.len() + c.len() > max_bytes {
                    return Err((413, "payload_too_large", format!("audio files must be at most {} MB", max_bytes >> 20)));
                }
                buf.extend_from_slice(&c);
            }
            f.file = Bytes::from(buf);
        } else {
            let v = field.text().await.map_err(|_| bad("malformed multipart field"))?;
            if v.len() > 4096 {
                return Err(bad("form field too long"));
            }
            let v = v.trim().to_string();
            match name.as_str() {
                "model" => f.model = v,
                "language" => f.language = v.to_lowercase(),
                "prompt" => f.prompt = v.chars().take(MAX_HINT_CHARS).collect(),
                "response_format" => f.format = v.to_lowercase(),
                "correction" => f.correction = !matches!(v.to_lowercase().as_str(), "false" | "0" | "no" | "off"),
                _ => {} // temperature, timestamp_granularities[], ... are accepted and ignored
            }
        }
    }
    if f.file.is_empty() {
        return Err(bad("the 'file' field with an audio file is required"));
    }
    if !(f.model.is_empty() || f.model == MODEL_ID || MODEL_ALIASES.contains(&f.model.as_str())) {
        return Err((400, "model_not_found", format!("unknown model; use {MODEL_ID}")));
    }
    if !f.language.is_empty() && !LANGS.contains(&f.language.as_str()) {
        return Err(bad(&format!("unsupported language; use one of {} or omit it to auto-detect", LANGS.join(", "))));
    }
    if !["json", "text", "verbose_json", "srt", "vtt"].contains(&f.format.as_str()) {
        return Err(bad("response_format must be json, text, verbose_json, srt or vtt"));
    }
    Ok(f)
}

/// The tail of `s`, at most `n` characters, starting on a char boundary.
fn tail(s: &str, n: usize) -> &str {
    let count = s.chars().count();
    if count <= n {
        return s;
    }
    let (i, _) = s.char_indices().nth(count - n).unwrap();
    &s[i..]
}

/// How many whitespace-separated words differ between `a` and `b` (longest common subsequence), and the
/// word count of `a`. A real correction swaps a few words; a rewrite changes many.
fn words_changed(a: &str, b: &str) -> (usize, usize) {
    let (x, y): (Vec<&str>, Vec<&str>) = (a.split_whitespace().collect(), b.split_whitespace().collect());
    let mut prev = vec![0usize; y.len() + 1];
    for xi in &x {
        let mut cur = vec![0usize; y.len() + 1];
        for (j, yj) in y.iter().enumerate() {
            cur[j + 1] = if xi == yj { prev[j] + 1 } else { cur[j].max(prev[j + 1]) };
        }
        prev = cur;
    }
    (x.len().max(y.len()) - prev[y.len()], x.len())
}

/// One Solar call for one segment. Returns None on any failure or when the answer is not a plausible correction
/// (empty, its length is far from the original, or it rewrote the sentence instead of swapping a few words),
/// so the caller keeps the raw text.
async fn correct_one(key: &str, context: &str, hints: &str, seg: &str) -> Option<String> {
    let mut user = String::new();
    if !hints.is_empty() {
        user.push_str(&format!("<hints>\n{hints}\n</hints>\n"));
    }
    user.push_str(&format!("<context>\n{}\n</context>\n", if context.is_empty() { "(start of recording)" } else { context }));
    user.push_str(&format!("<segment>\n{seg}\n</segment>"));
    let body = json!({"model": SOLAR_MODEL, "temperature": 0, "messages": [
        {"role": "system", "content": CORRECT_SYSTEM}, {"role": "user", "content": user}]});
    let r = solar().post(SOLAR_CHAT_URL).bearer_auth(key).json(&body).send().await.ok()?;
    if !r.status().is_success() {
        return None;
    }
    let v: Value = r.json().await.ok()?;
    let out = v["choices"][0]["message"]["content"].as_str()?.trim().to_string();
    let (a, b) = (seg.chars().count() as f64, out.chars().count() as f64);
    if out.is_empty() || b < a * 0.6 || b > a * 1.5 + 10.0 {
        return None;
    }
    let (changed, words) = words_changed(seg, &out);
    if changed > (words / 5).max(3) {
        return None;
    }
    Some(out)
}

/// Correct every segment, a few at a time. The context of a segment is the raw transcript just before it, so
/// the calls do not depend on each other. Returns how many segments changed.
async fn correct(key: &str, hints: &str, segs: &mut [Seg]) -> usize {
    let mut ctx = Vec::with_capacity(segs.len());
    let mut before = String::new();
    for s in segs.iter() {
        ctx.push(tail(&before, CONTEXT_CHARS).to_string());
        before.push_str(&s.raw);
        before.push(' ');
    }
    let jobs: Vec<(String, String)> = segs.iter().zip(ctx).map(|(s, c)| (c, s.raw.clone())).collect();
    let fixed: Vec<Option<String>> = futures_util::stream::iter(jobs)
        .map(|(c, raw)| async move { correct_one(key, &c, hints, &raw).await })
        .buffered(CORRECT_PARALLEL)
        .collect()
        .await;
    let mut changed = 0;
    for (s, f) in segs.iter_mut().zip(fixed) {
        if let Some(t) = f {
            if t != s.raw {
                changed += 1;
                s.text = t;
            }
        }
    }
    changed
}

fn stamp(t: f64, sep: char) -> String {
    let ms = (t.max(0.0) * 1000.0).round() as u64;
    format!("{:02}:{:02}:{:02}{}{:03}", ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, sep, ms % 1000)
}

fn plain(ctype: &'static str, body: String) -> Response {
    ([(header::CONTENT_TYPE, HeaderValue::from_static(ctype)), (header::CACHE_CONTROL, HeaderValue::from_static("no-store"))], body).into_response()
}

async fn transcribe(State(app): State<Arc<App>>, req: Request) -> Response {
    let h = req.headers().clone();
    let caller = match app.auth.check(&app.limiter, &h).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let f = match read_form(req, MAX_UPLOAD_BYTES).await {
        Ok(f) => f,
        Err((code, status, msg)) => return api_err(code, status, &msg),
    };
    run(&caller.owner, &caller.key, f, None).await
}

fn demo_left(app: &App, h: &HeaderMap) -> usize {
    DEMO_PER_DAY.saturating_sub(app.limiter.count(&format!("demo:{}", client_ip(h)), DAY))
}

/// `GET /v1/demo/quota`: how many keyless demo requests this address has left today.
async fn demo_quota(State(app): State<Arc<App>>, h: HeaderMap) -> Response {
    json(&json!({"enabled": app.demo_key.is_some(), "limit": DEMO_PER_DAY, "remaining": demo_left(&app, &h),
        "max_file_mb": DEMO_MAX_BYTES >> 20, "max_audio_seconds": DEMO_MAX_AUDIO_S}))
}

/// `POST /v1/demo/transcriptions`: the demo page's keyless try-it. Only same-origin browser requests are taken
/// (browsers set Sec-Fetch-Site themselves and other sites cannot send the custom header without CORS), and
/// each address gets a few per day; API users bring their own key to /v1/audio/transcriptions.
async fn demo(State(app): State<Arc<App>>, req: Request) -> Response {
    let h = req.headers().clone();
    let Some(key) = app.demo_key.clone() else {
        return api_err(503, "demo_unavailable", "The keyless demo is not enabled; use /v1/audio/transcriptions with your Upstage API key.");
    };
    if !from_demo_page(&h) {
        return api_err(403, "demo_only", "This endpoint serves the demo page only. Use POST /v1/audio/transcriptions with your Upstage API key.");
    }
    let ip = client_ip(&h);
    if !app.limiter.allow(&format!("demo:{ip}"), DEMO_PER_DAY, DAY) {
        return api_err(429, "demo_quota_exceeded", &format!("The free demo allows {DEMO_PER_DAY} transcriptions per day. Use your own Upstage API key for more."));
    }
    if !app.limiter.allow("demo:all", DEMO_TOTAL_PER_DAY, DAY) {
        return api_err(429, "demo_quota_exceeded", "The free demo has reached today's total limit. Use your own Upstage API key.");
    }
    let f = match read_form(req, DEMO_MAX_BYTES).await {
        Ok(f) => f,
        Err((code, status, msg)) => return api_err(code, status, &msg),
    };
    let mut resp = run("demo", &key, f, Some(DEMO_MAX_AUDIO_S)).await;
    if let Ok(v) = HeaderValue::from_str(&demo_left(&app, &h).to_string()) {
        resp.headers_mut().insert("x-demo-remaining", v);
    }
    resp
}

/// `POST /v1/demo/partial`: what has been said so far, for the live preview while the demo page is recording.
/// The page sends the recording-so-far every couple of seconds; only the recognizer runs. It does not count
/// against the daily demo quota (the final, corrected request does) but has its own per-address limits.
async fn partial(State(app): State<Arc<App>>, req: Request) -> Response {
    let h = req.headers().clone();
    if !from_demo_page(&h) {
        return api_err(403, "demo_only", "This endpoint serves the demo page only. Use POST /v1/audio/transcriptions with your Upstage API key.");
    }
    let ip = client_ip(&h);
    if !app.limiter.allow(&format!("partial:{ip}"), PARTIAL_PER_MIN, Duration::from_secs(60))
        || !app.limiter.allow(&format!("partial-day:{ip}"), PARTIAL_PER_DAY, DAY)
    {
        return api_err(429, "rate_limit_exceeded", "Too many live previews; the final transcription still works.");
    }
    let f = match read_form(req, PARTIAL_MAX_BYTES).await {
        Ok(f) => f,
        Err((code, status, msg)) => return api_err(code, status, &msg),
    };
    let Ok(_permit) = partial_inflight().try_acquire() else {
        return api_err(429, "too_many_requests", "busy");
    };
    let mut url = format!("{ASR_WORKER}/transcribe");
    if !f.language.is_empty() {
        url.push_str(&format!("?language={}", f.language));
    }
    match worker().post(&url).body(f.file).send().await {
        Ok(r) if r.status().is_success() => match r.json::<WorkerOut>().await {
            Ok(o) => json(&json!({"text": o.segments.iter().map(|s| s.text.as_str()).collect::<Vec<_>>().join(" "), "duration": o.duration})),
            Err(_) => api_err(502, "transcription_failed", "invalid worker response"),
        },
        Ok(r) if r.status().as_u16() == 400 => api_err(400, "invalid_request_error", "audio could not be decoded yet"),
        _ => api_err(503, "service_unavailable", "The transcription worker is not available right now."),
    }
}

/// Transcribe, correct and format one upload. `max_audio_s` caps the audio length (demo only).
async fn run(owner: &str, key: &str, f: Form, max_audio_s: Option<f64>) -> Response {
    let Ok(_permit) = inflight().try_acquire() else {
        return api_err(429, "too_many_requests", "The transcription service is busy; try again in a moment.");
    };
    let t0 = Instant::now();
    let mut url = format!("{ASR_WORKER}/transcribe");
    if !f.language.is_empty() {
        url.push_str(&format!("?language={}", f.language));
    }
    let bytes = f.file.len();
    let out: WorkerOut = match worker().post(&url).body(f.file).send().await {
        Ok(r) if r.status().is_success() => match r.json().await {
            Ok(o) => o,
            Err(_) => return api_err(502, "transcription_failed", "The transcription worker returned an invalid response."),
        },
        Ok(r) if r.status().as_u16() == 400 => {
            let msg = r.json::<Value>().await.ok().and_then(|v| v["error"].as_str().map(String::from)).unwrap_or_else(|| "invalid audio".into());
            return api_err(400, "invalid_request_error", &msg);
        }
        _ => return api_err(503, "service_unavailable", "The transcription worker is not available right now. Try again shortly."),
    };
    if max_audio_s.is_some_and(|m| out.duration > m) {
        return api_err(400, "audio_too_long", "The free demo takes audio up to 10 minutes. Use your own Upstage API key for longer files.");
    }
    let asr_s = t0.elapsed().as_secs_f64();
    let mut segs: Vec<Seg> = out.segments.into_iter().map(|s| Seg { start: s.start, end: s.end, text: s.text.clone(), raw: s.text }).collect();
    let corrected = f.correction && !segs.is_empty();
    let changed = if corrected { correct(key, &f.prompt, &mut segs).await } else { 0 };
    log(format!("stt owner={} bytes={bytes} audio={:.1}s segs={} asr={asr_s:.2}s total={:.2}s corrected={corrected} changed={changed} fmt={}",
        &owner[..owner.len().min(10)], out.duration, segs.len(), t0.elapsed().as_secs_f64(), f.format));

    let text = segs.iter().map(|s| s.text.as_str()).collect::<Vec<_>>().join(" ");
    match f.format.as_str() {
        "text" => plain("text/plain; charset=utf-8", text + "\n"),
        "srt" => plain("application/x-subrip; charset=utf-8",
            segs.iter().enumerate().map(|(i, s)| format!("{}\n{} --> {}\n{}\n\n", i + 1, stamp(s.start, ','), stamp(s.end, ','), s.text)).collect()),
        "vtt" => plain("text/vtt; charset=utf-8",
            "WEBVTT\n\n".to_string() + &segs.iter().map(|s| format!("{} --> {}\n{}\n\n", stamp(s.start, '.'), stamp(s.end, '.'), s.text)).collect::<String>()),
        "verbose_json" => json(&json!({
            "task": "transcribe", "language": f.language, "duration": out.duration, "text": text,
            "segments": segs.iter().enumerate().map(|(i, s)| {
                let mut v = json!({"id": i, "seek": 0, "start": s.start, "end": s.end, "text": s.text, "tokens": [],
                    "temperature": 0.0, "avg_logprob": 0.0, "compression_ratio": 0.0, "no_speech_prob": 0.0});
                if s.text != s.raw {
                    v["raw_text"] = json!(s.raw); // what the recognizer heard before the Solar correction
                }
                v
            }).collect::<Vec<_>>(),
            "correction": {"applied": corrected, "model": if corrected { SOLAR_MODEL } else { "" }, "segments_changed": changed},
        })),
        _ => json(&json!({"text": text})),
    }
}

/// `GET /v1/models`: what the OpenAI SDKs list. Needs a valid key, like the rest of the API.
async fn models(State(app): State<Arc<App>>, h: HeaderMap) -> Response {
    if let Err(r) = app.auth.check(&app.limiter, &h).await {
        return r;
    }
    json(&json!({"object": "list", "data": [{"id": MODEL_ID, "object": "model", "created": 1765152000, "owned_by": "upstage",
        "languages": LANGS, "aliases": MODEL_ALIASES}]}))
}

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/v1/audio/transcriptions", post(transcribe).layer(DefaultBodyLimit::disable())) // capped while reading
        .route("/v1/demo/transcriptions", post(demo).layer(DefaultBodyLimit::disable()))
        .route("/v1/demo/partial", post(partial).layer(DefaultBodyLimit::disable()))
        .route("/v1/demo/quota", get(demo_quota))
        .route("/v1/models", get(models))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stamps() {
        assert_eq!(stamp(3661.5, ','), "01:01:01,500");
        assert_eq!(stamp(0.0, '.'), "00:00:00.000");
    }

    #[test]
    fn rewrites_are_told_from_word_swaps() {
        assert_eq!(words_changed("a b c d", "a x c d"), (1, 4));
        assert_eq!(words_changed("a b c d", "a b c d"), (0, 4));
        assert_eq!(words_changed("a b c d e", "e d c b a").0, 4);
    }

    #[test]
    fn tail_is_char_safe() {
        assert_eq!(tail("가나다라", 2), "다라");
        assert_eq!(tail("ab", 5), "ab");
    }
}
