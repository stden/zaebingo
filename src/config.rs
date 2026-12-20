use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::Connection;
use serde_json::json;
use subtle::ConstantTimeEq;

#[derive(Clone, Debug)]
pub struct Settings {
    pub openai_api_key: String,
    pub openai_vision_model: String,
    pub openai_vision_fallback_model: String,
    pub openai_base_url: String,
    pub shazam_base_url: String,
    pub itunes_base_url: String,
    pub lrclib_base_url: String,
    pub ffmpeg_bin: String,
    pub ffmpeg_timeout_secs: u64,
    pub zaebingo_pin: String,
    pub public_base_url: String,
    pub brand_name: String,
    pub db_path: String,
    pub max_upload_bytes: usize,
    pub bind_addr: String,
    pub static_dir: String,
}

impl Settings {
    pub fn load() -> Self {
        let db_path = env_or("ZAEBINGO_DB_PATH", "data/zaebingo.db");
        let db = load_db_settings(Path::new(&db_path));

        Self {
            openai_api_key: cfg_or(&db, "OPENAI_API_KEY", "openai_api_key", ""),
            openai_vision_model: cfg_or(&db, "OPENAI_VISION_MODEL", "openai_vision_model", "gpt-4.1"),
            openai_vision_fallback_model: cfg_or(
                &db,
                "OPENAI_VISION_FALLBACK_MODEL",
                "openai_vision_fallback_model",
                "gpt-4o",
            ),
            openai_base_url: cfg_or(&db, "OPENAI_BASE_URL", "openai_base_url", "https://api.openai.com"),
            shazam_base_url: cfg_or(&db, "SHAZAM_BASE_URL", "shazam_base_url", "https://amp.shazam.com"),
            itunes_base_url: cfg_or(&db, "ITUNES_BASE_URL", "itunes_base_url", "https://itunes.apple.com"),
            lrclib_base_url: cfg_or(&db, "LRCLIB_BASE_URL", "lrclib_base_url", "https://lrclib.net"),
            ffmpeg_bin: cfg_or(&db, "FFMPEG_BIN", "ffmpeg_bin", "ffmpeg"),
            ffmpeg_timeout_secs: cfg_or(&db, "FFMPEG_TIMEOUT_SECS", "ffmpeg_timeout_secs", "15")
                .parse::<u64>()
                .ok()
                .filter(|&n| n > 0)
                .unwrap_or(15),
            zaebingo_pin: cfg_or(&db, "ZAEBINGO_PIN", "zaebingo_pin", ""),
            public_base_url: cfg_or(
                &db,
                "PUBLIC_BASE_URL",
                "public_base_url",
                "http://localhost:8290",
            )
            .trim_end_matches('/')
            .to_string(),
            brand_name: cfg_or(&db, "BRAND_NAME", "brand_name", "ЗаеБинго"),
            db_path,
            max_upload_bytes: cfg_or(&db, "MAX_UPLOAD_BYTES", "max_upload_bytes", "12582912")
                .parse::<usize>()
                .ok()
                .filter(|&n| n > 0)
                .unwrap_or(12 * 1024 * 1024),
            bind_addr: cfg_or(&db, "BIND_ADDR", "bind_addr", "127.0.0.1:8290"),
            static_dir: cfg_or(&db, "STATIC_DIR", "static_dir", "static"),
        }
    }
}

fn env_trimmed(name: &str) -> String {
    std::env::var(name).unwrap_or_default().trim().to_string()
}

fn env_or(name: &str, default: &str) -> String {
    let v = env_trimmed(name);
    if v.is_empty() {
        default.to_string()
    } else {
        v
    }
}

fn cfg_or(db: &HashMap<String, String>, env_key: &str, db_key: &str, default: &str) -> String {
    let ev = env_trimmed(env_key);
    if !ev.is_empty() {
        return ev;
    }
    if let Some(dv) = db.get(db_key).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        return dv.to_string();
    }
    default.to_string()
}

pub fn init_db(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|e| format!("DB dir error: {e}"))?;
    }
    let conn = Connection::open(path).map_err(|e| format!("DB open error: {e}"))?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS settings (\
            key TEXT PRIMARY KEY,\
            value TEXT NOT NULL,\
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())\
        );",
    )
    .map_err(|e| format!("DB init error: {e}"))?;
    Ok(conn)
}

pub fn save_db_setting(path: &Path, key: &str, value: &str) -> Result<(), String> {
    let conn = init_db(path)?;
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, unixepoch()) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        rusqlite::params![key, value],
    )
    .map_err(|e| format!("DB write error: {e}"))?;
    Ok(())
}

pub fn load_db_settings(path: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if !path.exists() {
        return map;
    }
    let Ok(conn) = Connection::open(path) else {
        return map;
    };
    let Ok(mut stmt) = conn.prepare("SELECT key, value FROM settings") else {
        return map;
    };
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0).unwrap_or_default(),
                row.get::<_, String>(1).unwrap_or_default(),
            ))
        })
        .expect("query settings");
    for (k, v) in rows.flatten() {
        map.insert(k.trim().to_string(), v.trim().to_string());
    }
    map
}

/// Constant-time PIN verification. Empty expected PIN means access is open.
pub fn verify_pin_value(provided: &str, expected: &str) -> bool {
    if expected.is_empty() {
        return true;
    }
    let a = provided.trim().as_bytes();
    let b = expected.as_bytes();
    if a.is_empty() {
        return false;
    }
    a.ct_eq(b).into()
}

/// Trust X-Real-IP only when the direct TCP peer is loopback (Caddy).
pub fn get_client_ip(addr: SocketAddr, headers: &HeaderMap) -> String {
    let is_loopback = match addr.ip() {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback(),
    };
    if is_loopback {
        if let Some(real_ip) = headers.get("x-real-ip").and_then(|v| v.to_str().ok()) {
            let trimmed = real_ip.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    addr.ip().to_string()
}

pub struct SlidingWindowRateLimiter {
    events: Mutex<HashMap<(String, String), VecDeque<Instant>>>,
}

impl Default for SlidingWindowRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl SlidingWindowRateLimiter {
    pub fn new() -> Self {
        Self {
            events: Mutex::new(HashMap::new()),
        }
    }

    fn prune(dq: &mut VecDeque<Instant>, now: Instant, window: Duration) {
        while let Some(&front) = dq.front() {
            if now.duration_since(front) >= window {
                dq.pop_front();
            } else {
                break;
            }
        }
    }

    pub fn check_and_record(&self, bucket: &str, ip: &str, limit: usize, window_sec: u64) -> bool {
        let now = Instant::now();
        let window = Duration::from_secs(window_sec);
        let mut map = self.events.lock().expect("rate limiter lock");
        let dq = map.entry((bucket.to_string(), ip.to_string())).or_default();
        Self::prune(dq, now, window);
        if dq.len() >= limit {
            return false;
        }
        dq.push_back(now);
        true
    }

    pub fn is_limited(&self, bucket: &str, ip: &str, limit: usize, window_sec: u64) -> bool {
        let now = Instant::now();
        let window = Duration::from_secs(window_sec);
        let mut map = self.events.lock().expect("rate limiter lock");
        let Some(dq) = map.get_mut(&(bucket.to_string(), ip.to_string())) else {
            return false;
        };
        Self::prune(dq, now, window);
        dq.len() >= limit
    }

    pub fn record(&self, bucket: &str, ip: &str, window_sec: u64) {
        let now = Instant::now();
        let window = Duration::from_secs(window_sec);
        let mut map = self.events.lock().expect("rate limiter lock");
        let dq = map.entry((bucket.to_string(), ip.to_string())).or_default();
        Self::prune(dq, now, window);
        dq.push_back(now);
    }
}

pub fn json_error(status: StatusCode, detail: impl Into<String>) -> Response {
    (status, Json(json!({ "detail": detail.into() }))).into_response()
}

pub fn require_access_pin(
    settings: &Settings,
    limiter: &SlidingWindowRateLimiter,
    ip: &str,
    headers: &HeaderMap,
) -> Result<(), Response> {
    if settings.zaebingo_pin.is_empty() {
        return Ok(());
    }
    if limiter.is_limited("pin_fail", ip, 10, 300) {
        return Err(json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Слишком много неверных попыток ввода PIN. Подождите 5 минут.",
        ));
    }
    let provided = headers
        .get("x-access-pin")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !verify_pin_value(provided, &settings.zaebingo_pin) {
        limiter.record("pin_fail", ip, 300);
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "Неверный или отсутствует PIN-код доступа.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use std::net::{Ipv4Addr, Ipv6Addr};

    fn test_settings(pin: &str) -> Settings {
        Settings {
            openai_api_key: "sk-test".into(),
            openai_vision_model: "gpt-4.1".into(),
            openai_vision_fallback_model: "gpt-4o".into(),
            openai_base_url: "http://127.0.0.1".into(),
            shazam_base_url: "http://127.0.0.1".into(),
            itunes_base_url: "http://127.0.0.1".into(),
            lrclib_base_url: "http://127.0.0.1".into(),
            ffmpeg_bin: "ffmpeg".into(),
            ffmpeg_timeout_secs: 15,
            zaebingo_pin: pin.into(),
            public_base_url: "https://example.com".into(),
            brand_name: "ЗаеБинго".into(),
            db_path: String::new(),
            max_upload_bytes: 1024,
            bind_addr: "127.0.0.1:0".into(),
            static_dir: "static".into(),
        }
    }

    #[test]
    fn test_pin_verification() {
        assert!(verify_pin_value("424242", "424242"));
        assert!(verify_pin_value(" 424242 ", "424242"));
        assert!(!verify_pin_value("000000", "424242"));
        assert!(!verify_pin_value("", "424242"));
        assert!(!verify_pin_value("12", "424242"));
        assert!(verify_pin_value("", ""));
    }

    #[test]
    fn test_get_client_ip_trust_rules() {
        let mut h = HeaderMap::new();
        h.insert("x-real-ip", HeaderValue::from_static("203.0.113.10"));
        let loop4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 5555);
        let loop6 = SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 5555);
        let ext = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 7)), 5555);
        assert_eq!(get_client_ip(loop4, &h), "203.0.113.10");
        assert_eq!(get_client_ip(loop6, &h), "203.0.113.10");
        assert_eq!(get_client_ip(ext, &h), "198.51.100.7");
        assert_eq!(get_client_ip(loop4, &HeaderMap::new()), "127.0.0.1");

        let mut empty_h = HeaderMap::new();
        empty_h.insert("x-real-ip", HeaderValue::from_static("   "));
        assert_eq!(get_client_ip(loop4, &empty_h), "127.0.0.1");
    }

    #[test]
    fn test_rate_limiter_blocks_and_isolates_ips() {
        let rl = SlidingWindowRateLimiter::default();
        assert!(!rl.is_limited("b", "1.2.3.4", 3, 60));
        for _ in 0..3 {
            assert!(rl.check_and_record("b", "1.2.3.4", 3, 60));
        }
        assert!(rl.is_limited("b", "1.2.3.4", 3, 60));
        assert!(!rl.check_and_record("b", "1.2.3.4", 3, 60));
        assert!(rl.check_and_record("b", "5.6.7.8", 3, 60));

        // Window of 0s expires immediately
        rl.record("exp", "9.9.9.9", 0);
        assert!(!rl.is_limited("exp", "9.9.9.9", 1, 0));
    }

    #[test]
    fn test_require_access_pin_states() {
        let rl = SlidingWindowRateLimiter::new();
        let open = test_settings("");
        assert!(require_access_pin(&open, &rl, "1.1.1.1", &HeaderMap::new()).is_ok());

        let locked = test_settings("123456");
        let mut ok_h = HeaderMap::new();
        ok_h.insert("x-access-pin", HeaderValue::from_static("123456"));
        assert!(require_access_pin(&locked, &rl, "1.1.1.1", &ok_h).is_ok());

        for _ in 0..10 {
            let err = require_access_pin(&locked, &rl, "2.2.2.2", &HeaderMap::new()).unwrap_err();
            assert_eq!(err.status(), StatusCode::UNAUTHORIZED);
        }
        let err429 = require_access_pin(&locked, &rl, "2.2.2.2", &HeaderMap::new()).unwrap_err();
        assert_eq!(err429.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[test]
    fn test_sqlite_settings_and_env_precedence() {
        let base = std::env::temp_dir().join(format!("zb_cfg_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        // Missing DB file -> empty map
        let missing = base.join("missing.db");
        assert!(load_db_settings(&missing).is_empty());

        // Directory passed to load_db_settings -> Connection::open fails -> empty map
        assert!(load_db_settings(&base).is_empty());

        // Non-SQLite file -> prepare fails on load AND init_db fails on execute_batch/write
        let corrupt = base.join("corrupt.db");
        std::fs::write(&corrupt, b"not a sqlite database").unwrap();
        assert!(load_db_settings(&corrupt).is_empty());
        assert!(init_db(&corrupt).is_err());

        // Invalid parent path / empty path -> create_dir_all or open fails cleanly
        assert!(save_db_setting(&corrupt.join("sub.db"), "k", "v").is_err());
        assert!(init_db(&base).is_err());
        assert!(init_db(Path::new("")).is_ok());

        // Incompatible existing settings schema -> save_db_setting INSERT fails cleanly
        let bad_schema = base.join("bad_schema.db");
        {
            let c = Connection::open(&bad_schema).unwrap();
            c.execute_batch("CREATE TABLE settings (only_one TEXT);").unwrap();
        }
        assert!(save_db_setting(&bad_schema, "k", "v").is_err());

        // Writable DB in nested dir + upsert + Settings::load (env overrides DB)
        let db_path = base.join("nested").join("settings.db");
        save_db_setting(&db_path, "zaebingo_pin", "777888").unwrap();
        save_db_setting(&db_path, "zaebingo_pin", "424242").unwrap();
        save_db_setting(&db_path, "public_base_url", "https://example.org/").unwrap();
        save_db_setting(&db_path, "brand_name", "MyBrand").unwrap();
        save_db_setting(&db_path, "empty_val", "   ").unwrap();

        // Also test read error on readonly table write & query_map failure
        let conn = init_db(&db_path).unwrap();
        conn.execute_batch("CREATE TABLE bad(k TEXT); INSERT INTO bad VALUES (NULL);").unwrap();
        assert!(conn
            .execute("INSERT INTO missing_tbl VALUES (1)", [])
            .is_err());
        drop(conn);

        std::env::set_var("ZAEBINGO_DB_PATH", db_path.to_str().unwrap());
        std::env::set_var("PUBLIC_BASE_URL", "https://override.example/");
        std::env::set_var("FFMPEG_TIMEOUT_SECS", "7");
        std::env::set_var("MAX_UPLOAD_BYTES", "2048");

        let s_custom = Settings::load();
        assert_eq!(s_custom.zaebingo_pin, "424242");
        assert_eq!(s_custom.public_base_url, "https://override.example");
        assert_eq!(s_custom.brand_name, "MyBrand");
        assert_eq!(s_custom.ffmpeg_timeout_secs, 7);
        assert_eq!(s_custom.max_upload_bytes, 2048);

        std::env::remove_var("PUBLIC_BASE_URL");
        std::env::set_var("FFMPEG_TIMEOUT_SECS", "0");
        std::env::set_var("MAX_UPLOAD_BYTES", "0");
        let s_from_db = Settings::load();
        assert_eq!(s_from_db.public_base_url, "https://example.org");
        assert_eq!(s_from_db.ffmpeg_timeout_secs, 15);
        assert_eq!(s_from_db.max_upload_bytes, 12 * 1024 * 1024);

        let loaded_map = load_db_settings(&db_path);
        assert_eq!(cfg_or(&loaded_map, "NO_SUCH_ENV", "empty_val", "def"), "def");
        assert_eq!(env_or("NO_SUCH_ENV", "def"), "def");

        std::env::remove_var("ZAEBINGO_DB_PATH");
        std::env::remove_var("FFMPEG_TIMEOUT_SECS");
        std::env::remove_var("MAX_UPLOAD_BYTES");
        let _ = std::fs::remove_dir_all(&base);
    }
}
