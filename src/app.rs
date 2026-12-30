use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::{ConnectInfo, DefaultBodyLimit, Multipart, Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use tower_http::services::ServeDir;

use crate::config::{
    get_client_ip, json_error, require_access_pin, verify_pin_value, Settings,
    SlidingWindowRateLimiter,
};
use crate::{db, mcp, ocr, shazam};

pub struct AppState {
    pub settings: Settings,
    pub limiter: SlidingWindowRateLimiter,
    pub http: reqwest::Client,
}

#[derive(Deserialize)]
struct PinVerifyRequest {
    #[serde(default)]
    pin: String,
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
    #[serde(default = "default_mode")]
    mode: String,
    #[serde(default = "default_limit")]
    limit: usize,
}

fn default_mode() -> String {
    "all".to_string()
}

fn default_limit() -> usize {
    12
}

#[derive(Deserialize)]
struct LyricsQuery {
    #[serde(default)]
    artist: String,
    title: String,
}

#[derive(Deserialize)]
struct ChartsQuery {
    #[serde(default = "default_country")]
    country: String,
    #[serde(default = "default_chart_limit")]
    limit: usize,
}

fn default_country() -> String {
    "ee".to_string()
}

fn default_chart_limit() -> usize {
    25
}

#[derive(Deserialize)]
struct DeckUpsertRequest {
    #[serde(default = "default_deck_source")]
    source: String,
    cards: serde_json::Value,
    #[serde(default = "default_empty_array")]
    prize_marks: serde_json::Value,
}

fn default_deck_source() -> String {
    "browser".to_string()
}

fn default_empty_array() -> serde_json::Value {
    json!([])
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "status": "ok" }))
}

async fn api_config(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    Json(json!({
        "pin_required": !state.settings.zaebingo_pin.is_empty(),
        "ocr_available": !state.settings.openai_api_key.is_empty(),
        "shazam_available": true,
        "db_enabled": !state.settings.database_url.is_empty(),
        "brand_name": state.settings.brand_name,
        "max_upload_mb": state.settings.max_upload_bytes / (1024 * 1024),
        "backend": "rust-axum",
    }))
}

async fn api_pin_verify(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(payload): Json<PinVerifyRequest>,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if state.limiter.is_limited("pin_fail", &ip, 10, 300) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Слишком много неверных попыток ввода PIN. Подождите 5 минут.",
        );
    }
    if !verify_pin_value(&payload.pin, &state.settings.zaebingo_pin) {
        state.limiter.record("pin_fail", &ip, 300);
        return json_error(StatusCode::UNAUTHORIZED, "Неверный PIN-код.");
    }
    Json(json!({ "ok": true })).into_response()
}

async fn api_scan_card(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if let Err(resp) = require_access_pin(&state.settings, &state.limiter, &ip, &headers) {
        return resp;
    }
    if !state.limiter.check_and_record("scan_card", &ip, 20, 600) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Слишком много запросов сканирования. Подождите немного.",
        );
    }

    let mut image_bytes: Option<Vec<u8>> = None;
    let mut rows_hint: Option<usize> = None;
    let mut cols_hint: Option<usize> = None;

    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "image" => {
                let Ok(data) = field.bytes().await else {
                    return json_error(StatusCode::BAD_REQUEST, "Ошибка чтения файла изображения.");
                };
                if data.len() > state.settings.max_upload_bytes {
                    return json_error(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        format!(
                            "Файл слишком большой. Максимум — {} МБ.",
                            state.settings.max_upload_bytes / (1024 * 1024)
                        ),
                    );
                }
                image_bytes = Some(data.to_vec());
            }
            "rows" => {
                rows_hint = field
                    .text()
                    .await
                    .ok()
                    .and_then(|t| t.trim().parse::<usize>().ok());
            }
            "cols" => {
                cols_hint = field
                    .text()
                    .await
                    .ok()
                    .and_then(|t| t.trim().parse::<usize>().ok());
            }
            _ => {}
        }
    }

    let Some(bytes) = image_bytes else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "Не передано изображение карточки (поле image).",
        );
    };

    match ocr::scan_bingo_card(&state.http, &state.settings, &bytes, rows_hint, cols_hint).await {
        Ok(res) => Json(res).into_response(),
        Err(msg) => json_error(StatusCode::UNPROCESSABLE_ENTITY, msg),
    }
}

async fn api_recognize(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if let Err(resp) = require_access_pin(&state.settings, &state.limiter, &ip, &headers) {
        return resp;
    }
    if !state.limiter.check_and_record("recognize", &ip, 90, 600) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Слишком много запросов Shazam. Подождите немного.",
        );
    }

    let mut audio_bytes: Option<Vec<u8>> = None;
    let mut filename: Option<String> = None;

    while let Ok(Some(field)) = multipart.next_field().await {
        if field.name() == Some("audio") {
            filename = field.file_name().map(str::to_string);
            let Ok(data) = field.bytes().await else {
                return json_error(StatusCode::BAD_REQUEST, "Ошибка чтения аудиофайла.");
            };
            if data.len() > state.settings.max_upload_bytes {
                return json_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    format!(
                        "Файл слишком большой. Максимум — {} МБ.",
                        state.settings.max_upload_bytes / (1024 * 1024)
                    ),
                );
            }
            audio_bytes = Some(data.to_vec());
            break;
        }
    }

    let Some(bytes) = audio_bytes else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "Не передан аудиофайл (поле audio).",
        );
    };

    match shazam::recognize_audio(&state.http, &state.settings, &bytes, filename.as_deref()).await {
        Ok(res) => Json(res).into_response(),
        Err(msg) => json_error(StatusCode::UNPROCESSABLE_ENTITY, msg),
    }
}

async fn api_shazam_search(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(params): Query<SearchQuery>,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if let Err(resp) = require_access_pin(&state.settings, &state.limiter, &ip, &headers) {
        return resp;
    }
    if !state.limiter.check_and_record("shazam_meta", &ip, 60, 600) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Слишком много запросов поиска.",
        );
    }
    let res = shazam::search_tracks(
        &state.http,
        &state.settings,
        &params.q,
        &params.mode,
        params.limit,
    )
    .await;
    Json(res).into_response()
}

async fn api_shazam_track(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AxumPath(track_id): AxumPath<String>,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if let Err(resp) = require_access_pin(&state.settings, &state.limiter, &ip, &headers) {
        return resp;
    }
    if !state.limiter.check_and_record("shazam_meta", &ip, 60, 600) {
        return json_error(StatusCode::TOO_MANY_REQUESTS, "Слишком много запросов.");
    }
    match shazam::get_track_details(&state.http, &state.settings, &track_id).await {
        Ok(res) => Json(res).into_response(),
        Err(msg) => json_error(StatusCode::NOT_FOUND, msg),
    }
}

async fn api_shazam_lyrics(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(params): Query<LyricsQuery>,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if let Err(resp) = require_access_pin(&state.settings, &state.limiter, &ip, &headers) {
        return resp;
    }
    if !state.limiter.check_and_record("shazam_meta", &ip, 60, 600) {
        return json_error(StatusCode::TOO_MANY_REQUESTS, "Слишком много запросов.");
    }
    let res = shazam::fetch_lyrics(
        &state.http,
        &state.settings,
        &params.artist,
        &params.title,
        7,
    )
    .await;
    Json(res).into_response()
}

async fn api_shazam_charts(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(params): Query<ChartsQuery>,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if let Err(resp) = require_access_pin(&state.settings, &state.limiter, &ip, &headers) {
        return resp;
    }
    if !state.limiter.check_and_record("shazam_meta", &ip, 60, 600) {
        return json_error(StatusCode::TOO_MANY_REQUESTS, "Слишком много запросов.");
    }
    let res =
        shazam::get_top_charts(&state.http, &state.settings, &params.country, params.limit).await;
    Json(res).into_response()
}

async fn api_get_deck(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AxumPath(deck_id): AxumPath<String>,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if let Err(resp) = require_access_pin(&state.settings, &state.limiter, &ip, &headers) {
        return resp;
    }
    if state.settings.database_url.is_empty() {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "База данных PostgreSQL не настроена.",
        );
    }
    match db::get_deck(&state.settings.database_url, &deck_id) {
        Ok(Some(deck)) => Json(deck).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "Колода не найдена."),
        Err(msg) => json_error(StatusCode::UNPROCESSABLE_ENTITY, msg),
    }
}

async fn api_put_deck(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AxumPath(deck_id): AxumPath<String>,
    Json(payload): Json<DeckUpsertRequest>,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if let Err(resp) = require_access_pin(&state.settings, &state.limiter, &ip, &headers) {
        return resp;
    }
    if state.settings.database_url.is_empty() {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "База данных PostgreSQL не настроена.",
        );
    }
    match db::upsert_deck(
        &state.settings.database_url,
        &deck_id,
        &payload.source,
        &payload.cards,
        &payload.prize_marks,
    ) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(msg) => json_error(StatusCode::UNPROCESSABLE_ENTITY, msg),
    }
}

async fn api_list_recognitions(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AxumPath(deck_id): AxumPath<String>,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if let Err(resp) = require_access_pin(&state.settings, &state.limiter, &ip, &headers) {
        return resp;
    }
    if state.settings.database_url.is_empty() {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "База данных PostgreSQL не настроена.",
        );
    }
    match db::list_recognitions(&state.settings.database_url, &deck_id) {
        Ok(items) => Json(json!({ "items": items })).into_response(),
        Err(msg) => json_error(StatusCode::UNPROCESSABLE_ENTITY, msg),
    }
}

async fn api_append_recognition(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AxumPath(deck_id): AxumPath<String>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if let Err(resp) = require_access_pin(&state.settings, &state.limiter, &ip, &headers) {
        return resp;
    }
    if state.settings.database_url.is_empty() {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "База данных PostgreSQL не настроена.",
        );
    }
    match db::append_recognition(&state.settings.database_url, &deck_id, &payload) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(msg) => json_error(StatusCode::UNPROCESSABLE_ENTITY, msg),
    }
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let static_dir = state.settings.static_dir.clone();
    Router::new()
        .route("/health", get(health))
        .route("/api/config", get(api_config))
        .route("/api/pin/verify", post(api_pin_verify))
        .route("/api/scan-card", post(api_scan_card))
        .route("/api/recognize", post(api_recognize))
        .route("/api/shazam/search", get(api_shazam_search))
        .route("/api/shazam/track/{track_id}", get(api_shazam_track))
        .route("/api/shazam/lyrics", get(api_shazam_lyrics))
        .route("/api/shazam/charts", get(api_shazam_charts))
        .route("/api/decks/{deck_id}", get(api_get_deck).put(api_put_deck))
        .route(
            "/api/recognitions/{deck_id}",
            get(api_list_recognitions).post(api_append_recognition),
        )
        .route("/mcp", get(mcp::handle_mcp_get).post(mcp::handle_mcp_post))
        .fallback_service(ServeDir::new(static_dir))
        .layer(DefaultBodyLimit::max(15 * 1024 * 1024))
        .with_state(state)
}

pub async fn run_server<F>(listener: tokio::net::TcpListener, app: Router, shutdown: F)
where
    F: Future<Output = ()> + Send + 'static,
{
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await
    .expect("server failed");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::process::Stdio;

    async fn spawn_mock_backend_upstream() -> (
        String,
        tokio::sync::oneshot::Sender<()>,
        tokio::task::JoinHandle<()>,
    ) {
        let app = Router::new()
            .route(
                "/v1/chat/completions",
                post(|| async {
                    let content = json!({
                        "rows": 2,
                        "cols": 2,
                        "cells": [
                            { "row": 0, "col": 0, "artist": "ABBA", "title": "Dancing Queen" },
                            { "row": 0, "col": 1, "artist": "Queen", "title": "Radio Ga Ga" },
                            { "row": 1, "col": 0, "artist": "Кино", "title": "Группа крови" },
                            { "row": 1, "col": 1, "artist": "Жуки", "title": "Батарейка" }
                        ],
                        "notes": ""
                    })
                    .to_string();
                    Json(json!({ "choices": [{ "message": { "content": content } }] }))
                }),
            )
            .route(
                "/discovery/v5/en-US/US/iphone/-/tag/{u1}/{u2}",
                post(|| async {
                    Json(json!({ "track": { "key": "42", "title": "Test Song", "subtitle": "Test Artist" } }))
                }),
            )
            .route(
                "/discovery/v5/en-US/US/iphone/-/track/{id}",
                get(|AxumPath(id): AxumPath<String>| async move {
                    if id == "999" {
                        return (StatusCode::NOT_FOUND, Json(json!({})));
                    }
                    (StatusCode::OK, Json(json!({ "key": id, "title": "Track Detail", "subtitle": "Artist" })))
                }),
            )
            .route(
                "/search",
                get(|| async {
                    Json(json!({ "results": [{ "trackId": 1, "artistName": "ABBA", "trackName": "SOS" }] }))
                }),
            )
            .route(
                "/api/get",
                get(|| async {
                    Json(json!({ "artistName": "ABBA", "trackName": "SOS", "plainLyrics": "SOS line" }))
                }),
            )
            .route(
                "/{country}/rss/topsongs/limit={limit}/json",
                get(|| async {
                    Json(json!({
                        "feed": {
                            "entry": [{
                                "im:name": { "label": "Chart Hit" },
                                "im:artist": { "label": "Chart Artist" },
                                "im:image": [{ "label": "https://img/170x170bb.jpg" }]
                            }]
                        }
                    }))
                }),
            )
            .route("/api/search", get(|| async { Json(json!([])) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = rx.await;
                })
                .await;
        });
        (format!("http://{}", addr), tx, handle)
    }

    async fn spawn_test_app(
        max_upload_bytes: usize,
        database_url: String,
    ) -> (
        String,
        std::path::PathBuf,
        tokio::sync::oneshot::Sender<()>,
        tokio::task::JoinHandle<()>,
        tokio::sync::oneshot::Sender<()>,
        tokio::task::JoinHandle<()>,
    ) {
        let (up, up_tx, up_h) = spawn_mock_backend_upstream().await;
        let static_dir =
            std::env::temp_dir().join(format!("zb_app_static_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&static_dir).unwrap();
        std::fs::write(
            static_dir.join("index.html"),
            "<!doctype html><title>Test</title>",
        )
        .unwrap();

        let state = Arc::new(AppState {
            settings: Settings {
                database_url,
                openai_api_key: "sk-test".into(),
                openai_vision_model: "gpt-4.1".into(),
                openai_vision_fallback_model: "gpt-4o".into(),
                openai_base_url: up.clone(),
                shazam_base_url: up.clone(),
                itunes_base_url: up.clone(),
                lrclib_base_url: up,
                ffmpeg_bin: "ffmpeg".into(),
                ffmpeg_timeout_secs: 15,
                zaebingo_pin: "654321".into(),
                public_base_url: "https://example.com".into(),
                brand_name: "ЗаеБинго".into(),
                max_upload_bytes,
                bind_addr: "127.0.0.1:0".into(),
                static_dir: static_dir.to_string_lossy().to_string(),
            },
            limiter: SlidingWindowRateLimiter::new(),
            http: reqwest::Client::new(),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let handle = tokio::spawn(async move {
            run_server(listener, build_router(state), async move {
                let _ = rx.await;
            })
            .await;
        });
        (
            format!("http://{}", addr),
            static_dir,
            tx,
            handle,
            up_tx,
            up_h,
        )
    }

    async fn send_truncated_multipart(host_port: &str, path: &str, field_name: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(host_port).await.unwrap();
        let partial = format!(
            "--b\r\nContent-Disposition: form-data; name=\"{field_name}\"; filename=\"x.bin\"\r\nContent-Type: application/octet-stream\r\n\r\nhello"
        );
        let req = format!(
            "POST {path} HTTP/1.1\r\nHost: {host_port}\r\nX-Access-Pin: 654321\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{partial}",
            partial.len() + 200
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        stream.shutdown().await.unwrap();
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).into_owned()
    }

    #[tokio::test]
    async fn test_http_endpoints_and_rate_limits() {
        let (base, static_dir, shutdown_tx, srv_h, up_tx, up_h) =
            spawn_test_app(100_000, String::new()).await;
        let client = reqwest::Client::new();

        // /health, /api/config, static index
        assert_eq!(
            client
                .get(format!("{base}/health"))
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            client
                .get(format!("{base}/api/config"))
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            client
                .get(format!("{base}/"))
                .send()
                .await
                .unwrap()
                .status(),
            200
        );

        // Unauthorized protected endpoints
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/search?q=abba"))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/track/1"))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/lyrics?title=SOS"))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/charts?country=ee"))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            client
                .get(format!("{base}/api/decks/d1"))
                .header("X-Real-IP", "10.0.0.2")
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            client
                .put(format!("{base}/api/decks/d1"))
                .header("X-Real-IP", "10.0.0.2")
                .json(&json!({ "cards": [{}] }))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            client
                .get(format!("{base}/api/recognitions/d1"))
                .header("X-Real-IP", "10.0.0.2")
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            client
                .post(format!("{base}/api/recognitions/d1"))
                .header("X-Real-IP", "10.0.0.2")
                .json(&json!({ "title": "A" }))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );

        // Authorized DB-disabled endpoints -> 503
        assert_eq!(
            client
                .get(format!("{base}/api/decks/d1"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            503
        );
        assert_eq!(
            client
                .put(format!("{base}/api/decks/d1"))
                .header("X-Access-Pin", "654321")
                .json(&json!({ "cards": [{}] }))
                .send()
                .await
                .unwrap()
                .status(),
            503
        );
        assert_eq!(
            client
                .get(format!("{base}/api/recognitions/d1"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            503
        );
        assert_eq!(
            client
                .post(format!("{base}/api/recognitions/d1"))
                .header("X-Access-Pin", "654321")
                .json(&json!({ "title": "A" }))
                .send()
                .await
                .unwrap()
                .status(),
            503
        );
        let no_pin_scan = reqwest::multipart::Form::new().text("rows", "2");
        assert_eq!(
            client
                .post(format!("{base}/api/scan-card"))
                .multipart(no_pin_scan)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        let no_pin_rec = reqwest::multipart::Form::new().text("x", "1");
        assert_eq!(
            client
                .post(format!("{base}/api/recognize"))
                .multipart(no_pin_rec)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );

        // /api/pin/verify: ok + 10 failures -> 429
        assert_eq!(
            client
                .post(format!("{base}/api/pin/verify"))
                .json(&json!({ "pin": "654321" }))
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        for _ in 0..10 {
            assert_eq!(
                client
                    .post(format!("{base}/api/pin/verify"))
                    .header("X-Real-IP", "10.0.0.5")
                    .json(&json!({ "pin": "000000" }))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                401
            );
        }
        assert_eq!(
            client
                .post(format!("{base}/api/pin/verify"))
                .header("X-Real-IP", "10.0.0.5")
                .json(&json!({ "pin": "654321" }))
                .send()
                .await
                .unwrap()
                .status(),
            429
        );

        // Authorized search / track / lyrics + rate limit 429
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/search?q=abba&mode=track"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/track/999"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/track/123"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/lyrics?artist=ABBA&title=SOS"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/charts"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        for _ in 0..55 {
            let _ = client
                .get(format!("{base}/api/shazam/lyrics?title=SOS"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap();
        }
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/charts?country=ee"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            429
        );
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/search?q=x"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            429
        );
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/track/1"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            429
        );
        assert_eq!(
            client
                .get(format!("{base}/api/shazam/lyrics?title=SOS"))
                .header("X-Access-Pin", "654321")
                .send()
                .await
                .unwrap()
                .status(),
            429
        );

        // /api/scan-card: missing -> 400, valid -> 200, invalid -> 422, rate-limit -> 429
        let empty_form = reqwest::multipart::Form::new()
            .text("other", "x")
            .text("rows", "2")
            .text("cols", "2");
        assert_eq!(
            client
                .post(format!("{base}/api/scan-card"))
                .header("X-Access-Pin", "654321")
                .multipart(empty_form)
                .send()
                .await
                .unwrap()
                .status(),
            400
        );
        let img = image::RgbaImage::from_pixel(32, 32, image::Rgba([255, 255, 255, 255]));
        let mut png = Cursor::new(Vec::new());
        img.write_to(&mut png, image::ImageFormat::Png).unwrap();
        let png_bytes = png.into_inner();
        let good_form = reqwest::multipart::Form::new()
            .part(
                "image",
                reqwest::multipart::Part::bytes(png_bytes.clone()).file_name("c.png"),
            )
            .text("rows", "2")
            .text("cols", "2");
        assert_eq!(
            client
                .post(format!("{base}/api/scan-card"))
                .header("X-Access-Pin", "654321")
                .multipart(good_form)
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        for _ in 0..18 {
            let f = reqwest::multipart::Form::new().part(
                "image",
                reqwest::multipart::Part::bytes(b"bad".to_vec()).file_name("c.png"),
            );
            assert_eq!(
                client
                    .post(format!("{base}/api/scan-card"))
                    .header("X-Access-Pin", "654321")
                    .multipart(f)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                422
            );
        }
        let rl_scan = reqwest::multipart::Form::new().part(
            "image",
            reqwest::multipart::Part::bytes(png_bytes).file_name("c.png"),
        );
        assert_eq!(
            client
                .post(format!("{base}/api/scan-card"))
                .header("X-Access-Pin", "654321")
                .multipart(rl_scan)
                .send()
                .await
                .unwrap()
                .status(),
            429
        );

        // /api/recognize: missing -> 400, tiny -> 422, valid -> 200, rate-limit -> 429
        let empty_aud = reqwest::multipart::Form::new().text("x", "1");
        assert_eq!(
            client
                .post(format!("{base}/api/recognize"))
                .header("X-Access-Pin", "654321")
                .multipart(empty_aud)
                .send()
                .await
                .unwrap()
                .status(),
            400
        );
        let tiny_aud = reqwest::multipart::Form::new().part(
            "audio",
            reqwest::multipart::Part::bytes(b"short".to_vec()).file_name("a.wav"),
        );
        assert_eq!(
            client
                .post(format!("{base}/api/recognize"))
                .header("X-Access-Pin", "654321")
                .multipart(tiny_aud)
                .send()
                .await
                .unwrap()
                .status(),
            422
        );
        let wav = tokio::process::Command::new("ffmpeg")
            .stdin(Stdio::null())
            .args([
                "-nostdin",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=1",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-f",
                "wav",
                "-",
            ])
            .output()
            .await
            .unwrap()
            .stdout;
        let ok_aud = reqwest::multipart::Form::new().part(
            "audio",
            reqwest::multipart::Part::bytes(wav).file_name("a.wav"),
        );
        assert_eq!(
            client
                .post(format!("{base}/api/recognize"))
                .header("X-Access-Pin", "654321")
                .multipart(ok_aud)
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        for _ in 0..87 {
            let f = reqwest::multipart::Form::new().part(
                "audio",
                reqwest::multipart::Part::bytes(b"s".to_vec()).file_name("a.wav"),
            );
            assert_eq!(
                client
                    .post(format!("{base}/api/recognize"))
                    .header("X-Access-Pin", "654321")
                    .multipart(f)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                422
            );
        }
        let rl_aud = reqwest::multipart::Form::new().part(
            "audio",
            reqwest::multipart::Part::bytes(b"s".to_vec()).file_name("a.wav"),
        );
        assert_eq!(
            client
                .post(format!("{base}/api/recognize"))
                .header("X-Access-Pin", "654321")
                .multipart(rl_aud)
                .send()
                .await
                .unwrap()
                .status(),
            429
        );

        // Oversized uploads -> 413 + PostgreSQL deck & recognition HTTP tests
        let mock_pg = db::mock_pg::MockPgServer::start();
        let mut tiny_handles = Vec::new();
        for test_db in std::iter::once(mock_pg.url()).chain(std::env::var("TEST_DATABASE_URL")) {
            let (tiny_base, tiny_static, tiny_tx, tiny_h, tiny_up_tx, tiny_up_h) =
                spawn_test_app(10, test_db).await;

            let deck_id = format!("test:http:{}", uuid::Uuid::new_v4());
            assert_eq!(
                client
                    .get(format!("{tiny_base}/api/decks/{deck_id}"))
                    .header("X-Access-Pin", "654321")
                    .send()
                    .await
                    .unwrap()
                    .status(),
                404
            );
            assert_eq!(
                client
                    .get(format!("{tiny_base}/api/decks/%20"))
                    .header("X-Access-Pin", "654321")
                    .send()
                    .await
                    .unwrap()
                    .status(),
                422
            );
            assert_eq!(
                client
                    .put(format!("{tiny_base}/api/decks/{deck_id}"))
                    .header("X-Access-Pin", "654321")
                    .json(&json!({ "cards": [{ "name": "Личная" }] }))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
            assert_eq!(
                client
                    .get(format!("{tiny_base}/api/decks/{deck_id}"))
                    .header("X-Access-Pin", "654321")
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
            assert_eq!(
                client
                    .put(format!("{tiny_base}/api/decks/bad"))
                    .header("X-Access-Pin", "654321")
                    .json(&json!({ "source": "bad", "cards": [{}] }))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                422
            );
            let ev = uuid::Uuid::new_v4().to_string();
            assert_eq!(
                client
                    .post(format!("{tiny_base}/api/recognitions/{deck_id}"))
                    .header("X-Access-Pin", "654321")
                    .json(&json!({ "id": ev, "artist": "ABBA", "title": "SOS", "source": "Shazam", "cells": [] }))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
            assert_eq!(
                client
                    .post(format!("{tiny_base}/api/recognitions/{deck_id}"))
                    .header("X-Access-Pin", "654321")
                    .json(&json!({ "title": "" }))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                422
            );
            assert_eq!(
                client
                    .get(format!("{tiny_base}/api/recognitions/{deck_id}"))
                    .header("X-Access-Pin", "654321")
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
            assert_eq!(
                client
                    .get(format!("{tiny_base}/api/recognitions/%20"))
                    .header("X-Access-Pin", "654321")
                    .send()
                    .await
                    .unwrap()
                    .status(),
                422
            );
            tiny_handles.push((
                tiny_base,
                tiny_static,
                tiny_tx,
                tiny_h,
                tiny_up_tx,
                tiny_up_h,
            ));
        }
        let tiny_base = tiny_handles[0].0.clone();
        let big_img = reqwest::multipart::Form::new().part(
            "image",
            reqwest::multipart::Part::bytes(vec![1u8; 64]).file_name("big.png"),
        );
        assert_eq!(
            client
                .post(format!("{tiny_base}/api/scan-card"))
                .header("X-Access-Pin", "654321")
                .multipart(big_img)
                .send()
                .await
                .unwrap()
                .status(),
            413
        );
        let big_aud = reqwest::multipart::Form::new().part(
            "audio",
            reqwest::multipart::Part::bytes(vec![1u8; 64]).file_name("big.wav"),
        );
        assert_eq!(
            client
                .post(format!("{tiny_base}/api/recognize"))
                .header("X-Access-Pin", "654321")
                .multipart(big_aud)
                .send()
                .await
                .unwrap()
                .status(),
            413
        );

        // Truncated multipart body mid-field -> 400
        let host_port = tiny_base.strip_prefix("http://").unwrap();
        assert!(
            send_truncated_multipart(host_port, "/api/scan-card", "image")
                .await
                .starts_with("HTTP/1.1 400")
        );
        assert!(
            send_truncated_multipart(host_port, "/api/recognize", "audio")
                .await
                .starts_with("HTTP/1.1 400")
        );

        // MCP endpoint: GET -> 405, POST initialize/ping/notifications/tools/calls/errors/rate-limit
        let mcp_get = client.get(format!("{base}/mcp")).send().await.unwrap();
        assert_eq!(mcp_get.status(), 405);

        let mcp_url = format!("{base}/mcp");
        let init = client
            .post(&mcp_url)
            .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }))
            .send()
            .await
            .unwrap();
        assert_eq!(init.status(), 200);
        assert_eq!(
            client
                .post(&mcp_url)
                .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
                .send()
                .await
                .unwrap()
                .status(),
            202
        );
        assert_eq!(
            client
                .post(&mcp_url)
                .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" }))
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        let list = client
            .post(&mcp_url)
            .json(&json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            list.json::<serde_json::Value>().await.unwrap()["result"]["tools"]
                .as_array()
                .unwrap()
                .len(),
            5
        );

        let rules = client.post(&mcp_url).json(&json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": "get_rules", "arguments": {} } })).send().await.unwrap();
        assert!(
            rules.json::<serde_json::Value>().await.unwrap()["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("ЗаеБинго")
        );

        let imp_ok = client.post(&mcp_url).json(&json!({
            "jsonrpc": "2.0", "id": 5, "method": "tools/call",
            "params": { "name": "import_cards", "arguments": { "cards": [{ "name": "Моя", "rows": 2, "cols": 2, "songs": ["A", "B", "C", "D"] }] } }
        })).send().await.unwrap();
        assert!(
            imp_ok.json::<serde_json::Value>().await.unwrap()["result"]["structuredContent"]["url"]
                .as_str()
                .unwrap()
                .starts_with("https://example.com/#cards=")
        );

        let imp_bad = client
            .post(&mcp_url)
            .json(&json!({
                "jsonrpc": "2.0", "id": 6, "method": "tools/call",
                "params": { "name": "import_cards", "arguments": { "cards": [] } }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            imp_bad.json::<serde_json::Value>().await.unwrap()["error"]["code"],
            -32602
        );

        let chk_ok = client.post(&mcp_url).json(&json!({
            "jsonrpc": "2.0", "id": 51, "method": "tools/call",
            "params": { "name": "check_cards", "arguments": { "query": "A", "cards": [{ "name": "Моя", "grid": [["A", "B"], ["C", "D"]], "marked": [1] }] } }
        })).send().await.unwrap();
        assert_eq!(
            chk_ok.json::<serde_json::Value>().await.unwrap()["result"]["structuredContent"]
                ["matches"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let chk_bad = client
            .post(&mcp_url)
            .json(&json!({
                "jsonrpc": "2.0", "id": 52, "method": "tools/call",
                "params": { "name": "check_cards", "arguments": { "cards": [] } }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            chk_bad.json::<serde_json::Value>().await.unwrap()["error"]["code"],
            -32602
        );

        let srch_ok = client.post(&mcp_url).json(&json!({
            "jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": { "name": "search_shazam", "arguments": { "query": "ABBA", "mode": "lyrics", "limit": 3 } }
        })).send().await.unwrap();
        assert_eq!(srch_ok.status(), 200);
        let srch_bad = client
            .post(&mcp_url)
            .json(&json!({
                "jsonrpc": "2.0", "id": 8, "method": "tools/call",
                "params": { "name": "search_shazam", "arguments": { "query": "   " } }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            srch_bad.json::<serde_json::Value>().await.unwrap()["error"]["code"],
            -32602
        );

        let lyr_ok = client.post(&mcp_url).json(&json!({
            "jsonrpc": "2.0", "id": 9, "method": "tools/call",
            "params": { "name": "get_lyrics", "arguments": { "artist": "ABBA", "title": "SOS" } }
        })).send().await.unwrap();
        assert_eq!(
            lyr_ok.json::<serde_json::Value>().await.unwrap()["result"]["structuredContent"]
                ["found"],
            true
        );
        let lyr_bad = client
            .post(&mcp_url)
            .json(&json!({
                "jsonrpc": "2.0", "id": 10, "method": "tools/call",
                "params": { "name": "get_lyrics", "arguments": { "title": "" } }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            lyr_bad.json::<serde_json::Value>().await.unwrap()["error"]["code"],
            -32602
        );

        let unk_tool = client
            .post(&mcp_url)
            .json(&json!({
                "jsonrpc": "2.0", "id": 11, "method": "tools/call",
                "params": { "name": "no_such_tool" }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            unk_tool.json::<serde_json::Value>().await.unwrap()["error"]["code"],
            -32602
        );

        let unk_method = client
            .post(&mcp_url)
            .json(&json!({
                "jsonrpc": "2.0", "id": 12, "method": "unknown/method"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            unk_method.json::<serde_json::Value>().await.unwrap()["error"]["code"],
            -32601
        );

        for _ in 0..48 {
            let _ = client
                .post(&mcp_url)
                .json(&json!({ "jsonrpc": "2.0", "id": 13, "method": "ping" }))
                .send()
                .await
                .unwrap();
        }
        assert_eq!(
            client
                .post(&mcp_url)
                .json(&json!({ "jsonrpc": "2.0", "id": 14, "method": "ping" }))
                .send()
                .await
                .unwrap()
                .status(),
            429
        );

        let _ = shutdown_tx.send(());
        let _ = srv_h.await;
        let _ = up_tx.send(());
        let _ = up_h.await;
        let _ = std::fs::remove_dir_all(&static_dir);
        for (_, tiny_static, tiny_tx, tiny_h, tiny_up_tx, tiny_up_h) in tiny_handles {
            let _ = tiny_tx.send(());
            let _ = tiny_h.await;
            let _ = tiny_up_tx.send(());
            let _ = tiny_up_h.await;
            let _ = std::fs::remove_dir_all(&tiny_static);
        }
    }
}
