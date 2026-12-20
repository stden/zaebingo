use std::io::Cursor;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use serde_json::{json, Value};

use crate::config::Settings;

const MAX_IMAGE_SIDE: u32 = 2048;
const MIN_GRID: usize = 2;
const MAX_GRID: usize = 9;

pub fn prepare_jpeg(image_bytes: &[u8]) -> Result<(Vec<u8>, u32, u32), String> {
    if image_bytes.is_empty() {
        return Err("Пустой файл изображения.".to_string());
    }
    let mut img = image::load_from_memory(image_bytes).map_err(|_| {
        "Не удалось прочитать изображение. Поддерживаются JPEG, PNG, WebP, GIF.".to_string()
    })?;

    if img.width() < 16 || img.height() < 16 {
        return Err("Изображение слишком маленькое для распознавания.".to_string());
    }
    if img.width().max(img.height()) > MAX_IMAGE_SIDE {
        img = img.resize(MAX_IMAGE_SIDE, MAX_IMAGE_SIDE, FilterType::Lanczos3);
    }
    let rgb = img.to_rgb8();
    let (w, h) = (rgb.width(), rgb.height());
    let mut out = Vec::new();
    let mut cursor = Cursor::new(&mut out);
    let mut enc = JpegEncoder::new_with_quality(&mut cursor, 88);
    enc.encode_image(&rgb).expect("in-memory JPEG encode");
    Ok((out, w, h))
}

pub fn build_prompt(rows_hint: Option<usize>, cols_hint: Option<usize>) -> String {
    let hint = match (rows_hint, cols_hint) {
        (Some(r), Some(c)) => format!(
            "The user indicates the grid size is EXACTLY {} rows by {} columns. ",
            r, c
        ),
        (Some(r), None) => format!("The user indicates the grid has {} rows. ", r),
        (None, Some(c)) => format!("The user indicates the grid has {} columns. ", c),
        (None, None) => String::new(),
    };
    format!(
        "You are an expert OCR assistant for a music bingo game («Музыкальное ЗаеБинго»). \
        The image shows a paper or digital bingo card containing a rectangular grid of songs \
        (commonly 4x9 personal or 5x5 team cards, Russian/Estonian/English/international hits). \
        {}Carefully detect the exact grid dimensions (rows x cols) and read EVERY cell row by row, \
        top to bottom, left to right (row 0..rows-1, col 0..cols-1). \
        Ignore decorative headers, logos, borders, table numbers, or QR codes outside the song grid. \
        Preserve exact original spelling and script (Cyrillic stays Cyrillic, Latin stays Latin). \
        For each cell:\n\
        - artist: artist/band name if printed or clearly separable (empty string if not shown)\n\
        - title: song title (if only one line of text exists without artist, put it in title)\n\
        - raw: exact full text read from the cell\n\
        - is_free: true if the cell is a FREE / BONUS / ЗаеБинго logo / star / empty bonus square\n\
        - already_marked: true if a pen/marker cross, X, checkmark, circle, or shading clearly marks the cell\n\
        Return ONLY valid JSON matching this schema:\n\
        {{\n\
          \"rows\": 5,\n\
          \"cols\": 5,\n\
          \"cells\": [\n\
            {{\"row\": 0, \"col\": 0, \"artist\": \"Руки Вверх\", \"title\": \"Крошка моя\", \"raw\": \"Руки Вверх - Крошка моя\", \"is_free\": false, \"already_marked\": false}}\n\
          ],\n\
          \"notes\": \"optional brief note in Russian about quality/glare or empty string\"\n\
        }}\n\
        Make sure cells contains exactly rows * cols items in strict row-major order.",
        hint
    )
}

fn clamp_dim(val: Option<usize>, fallback: usize) -> usize {
    val.unwrap_or(fallback).clamp(MIN_GRID, MAX_GRID)
}

pub fn normalize_ocr_payload(
    raw_payload: &Value,
    rows_hint: Option<usize>,
    cols_hint: Option<usize>,
) -> Result<Value, String> {
    let Some(raw_cells) = raw_payload.get("cells").and_then(|v| v.as_array()) else {
        return Err("На фото не удалось распознать таблицу с песнями.".to_string());
    };
    if raw_cells.is_empty() {
        return Err("На фото не удалось распознать таблицу с песнями.".to_string());
    }

    let max_row = raw_cells
        .iter()
        .filter_map(|c| c.get("row").and_then(|v| v.as_u64()))
        .max()
        .unwrap_or(0) as usize;
    let max_col = raw_cells
        .iter()
        .filter_map(|c| c.get("col").and_then(|v| v.as_u64()))
        .max()
        .unwrap_or(0) as usize;

    let reported_rows = raw_payload
        .get("rows")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize);
    let reported_cols = raw_payload
        .get("cols")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize);
    let rows = clamp_dim(rows_hint.or(reported_rows).or(Some(max_row + 1)), 5);
    let cols = clamp_dim(cols_hint.or(reported_cols).or(Some(max_col + 1)), 5);

    let mut grid: Vec<Vec<Option<&Value>>> = vec![vec![None; cols]; rows];
    let mut used = vec![false; raw_cells.len()];
    let mut placed = 0usize;

    for (idx, item) in raw_cells.iter().enumerate() {
        if !item.is_object() {
            used[idx] = true;
            continue;
        }
        if let (Some(r), Some(c)) = (
            item.get("row").and_then(|v| v.as_u64()).map(|n| n as usize),
            item.get("col").and_then(|v| v.as_u64()).map(|n| n as usize),
        ) {
            if r < rows && c < cols && grid[r][c].is_none() {
                grid[r][c] = Some(item);
                used[idx] = true;
                placed += 1;
            }
        }
    }

    if placed < rows * cols {
        let mut unplaced = raw_cells
            .iter()
            .enumerate()
            .filter(|(i, v)| !used[*i] && v.is_object())
            .map(|(_, v)| v);
        for row in &mut grid {
            for slot in row.iter_mut() {
                if slot.is_none() {
                    if let Some(nxt) = unplaced.next() {
                        *slot = Some(nxt);
                    }
                }
            }
        }
    }

    let mut cells_out = Vec::with_capacity(rows * cols);
    for (r, row) in grid.iter().enumerate() {
        for (c, slot) in row.iter().enumerate() {
            let src = *slot;
            let mut artist = src
                .and_then(|s| s.get("artist"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let mut title = src
                .and_then(|s| s.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let mut raw = src
                .and_then(|s| s.get("raw"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let is_free = src
                .and_then(|s| s.get("is_free"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let already_marked = src
                .and_then(|s| s.get("already_marked"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            if title.is_empty() && !raw.is_empty() && !is_free {
                let (parsed_artist, parsed_title) = if let Some((a, t)) = raw.split_once(" — ") {
                    (Some(a.trim()), t.trim())
                } else if let Some((a, t)) = raw.split_once(" - ") {
                    (Some(a.trim()), t.trim())
                } else {
                    (None, raw.as_str())
                };
                if artist.is_empty() {
                    if let Some(a) = parsed_artist {
                        artist = a.to_string();
                    }
                }
                title = parsed_title.to_string();
            }
            if raw.is_empty() && (!artist.is_empty() || !title.is_empty()) {
                raw = if !artist.is_empty() && !title.is_empty() {
                    format!("{} — {}", artist, title)
                } else if !title.is_empty() {
                    title.clone()
                } else {
                    artist.clone()
                };
            }
            if is_free && title.is_empty() {
                title = "FREE".to_string();
                artist.clear();
                raw = if raw.is_empty() {
                    "FREE".to_string()
                } else {
                    raw
                };
            }

            cells_out.push(json!({
                "row": r,
                "col": c,
                "artist": artist.chars().take(120).collect::<String>(),
                "title": title.chars().take(160).collect::<String>(),
                "raw": raw.chars().take(240).collect::<String>(),
                "is_free": is_free,
                "already_marked": already_marked || is_free,
            }));
        }
    }

    let notes: String = raw_payload
        .get("notes")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(400)
        .collect();

    Ok(json!({
        "rows": rows,
        "cols": cols,
        "cells": cells_out,
        "notes": notes,
    }))
}

async fn call_openai_vision(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
    b64_jpeg: &str,
    prompt: &str,
) -> Result<Value, String> {
    let body = json!({
        "model": model,
        "temperature": 0,
        "response_format": { "type": "json_object" },
        "max_tokens": 3500,
        "messages": [
            {
                "role": "system",
                "content": "You transcribe music bingo cards accurately into strict JSON."
            },
            {
                "role": "user",
                "content": [
                    { "type": "text", "text": prompt },
                    {
                        "type": "image_url",
                        "image_url": {
                            "url": format!("data:image/jpeg;base64,{}", b64_jpeg),
                            "detail": "high"
                        }
                    }
                ]
            }
        ]
    });

    let url = format!("{}/v1/chat/completions", base_url.trim_end_matches('/'));
    let resp = client
        .post(url)
        .bearer_auth(api_key)
        .json(&body)
        .timeout(Duration::from_secs(55))
        .send()
        .await
        .map_err(|e| format!("Ошибка сети OpenAI ({}): {}", model, e))?;

    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        let brief: String = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v.get("error")?.get("message")?.as_str().map(str::to_string))
            .unwrap_or_else(|| text.chars().take(180).collect());
        return Err(format!(
            "HTTP {} от OpenAI ({}): {}",
            status.as_u16(),
            model,
            brief
        ));
    }

    let data: Value = resp
        .json()
        .await
        .map_err(|_| "Некорректный JSON-ответ от OpenAI.".to_string())?;
    let content = data
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Пустой ответ от модели распознавания.".to_string())?;

    let parsed: Value = serde_json::from_str(content).map_err(|_| {
        "Модель вернула некорректный JSON. Попробуйте сделать фото чётче.".to_string()
    })?;
    if !parsed.is_object() {
        return Err("Ожидался JSON-объект от модели распознавания.".to_string());
    }
    Ok(parsed)
}

pub async fn scan_bingo_card(
    client: &reqwest::Client,
    settings: &Settings,
    image_bytes: &[u8],
    rows_hint: Option<usize>,
    cols_hint: Option<usize>,
) -> Result<Value, String> {
    if settings.openai_api_key.is_empty() {
        return Err("OPENAI_API_KEY не настроен на сервере.".to_string());
    }
    let r_hint = rows_hint.filter(|&n| (MIN_GRID..=MAX_GRID).contains(&n));
    let c_hint = cols_hint.filter(|&n| (MIN_GRID..=MAX_GRID).contains(&n));

    let bytes_owned = image_bytes.to_vec();
    let (jpeg, w, h) = tokio::task::spawn_blocking(move || prepare_jpeg(&bytes_owned))
        .await
        .expect("join image task")?;

    let b64 = BASE64.encode(&jpeg);
    let prompt = build_prompt(r_hint, c_hint);

    let mut models = vec![settings.openai_vision_model.clone()];
    if !settings.openai_vision_fallback_model.is_empty()
        && settings.openai_vision_fallback_model != settings.openai_vision_model
    {
        models.push(settings.openai_vision_fallback_model.clone());
    }

    let mut last_err = String::new();
    let mut parsed_opt: Option<(String, Value)> = None;
    for model in models {
        match call_openai_vision(
            client,
            &settings.openai_base_url,
            &settings.openai_api_key,
            &model,
            &b64,
            &prompt,
        )
        .await
        {
            Ok(v) => {
                parsed_opt = Some((model, v));
                break;
            }
            Err(e) => {
                eprintln!("[zb-server] Vision model {} failed: {}", model, e);
                last_err = e;
            }
        }
    }

    let Some((used_model, parsed)) = parsed_opt else {
        return Err(last_err);
    };

    let mut result = normalize_ocr_payload(&parsed, r_hint, c_hint)?;
    let obj = result
        .as_object_mut()
        .expect("normalized payload is object");
    obj.insert("model".to_string(), json!(used_model));
    obj.insert("image_size".to_string(), json!({ "width": w, "height": h }));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State;
    use axum::http::StatusCode;
    use axum::routing::post;
    use axum::{Json, Router};
    use image::{ImageFormat, RgbaImage};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn make_png(w: u32, h: u32) -> Vec<u8> {
        let img = RgbaImage::from_pixel(w, h, image::Rgba([255, 255, 255, 128]));
        let mut buf = Cursor::new(Vec::new());
        img.write_to(&mut buf, ImageFormat::Png).unwrap();
        buf.into_inner()
    }

    #[test]
    fn test_prepare_jpeg_validations_and_resize() {
        assert!(prepare_jpeg(&[]).is_err());
        assert!(prepare_jpeg(b"not-an-image").is_err());
        assert!(prepare_jpeg(&make_png(8, 8)).is_err());
        assert!(prepare_jpeg(&make_png(32, 8)).is_err());

        let (jpg, w, h) = prepare_jpeg(&make_png(64, 48)).unwrap();
        assert!(!jpg.is_empty());
        assert_eq!((w, h), (64, 48));

        let (_big_jpg, bw, bh) = prepare_jpeg(&make_png(2400, 1200)).unwrap();
        assert!(bw.max(bh) <= MAX_IMAGE_SIDE);
    }

    #[test]
    fn test_build_prompt_variants() {
        assert!(build_prompt(Some(4), Some(5)).contains("EXACTLY 4 rows by 5 columns"));
        assert!(build_prompt(Some(4), None).contains("4 rows"));
        assert!(build_prompt(None, Some(5)).contains("5 columns"));
        assert!(!build_prompt(None, None).contains("EXACTLY"));
    }

    #[test]
    fn test_normalize_ocr_payload_all_branches() {
        let raw = json!({
            "rows": 2,
            "cols": 2,
            "cells": [
                "skip-non-object",
                { "row": 0, "col": 0, "artist": "ABBA", "title": "Dancing Queen", "already_marked": true },
                { "row": 0, "col": 0, "artist": "Dup", "title": "DupInEmptySlot" },
                { "row": 99, "col": 0, "raw": "OutOfBounds — IgnoredBounds" },
                { "row": 0, "col": 99, "raw": "OutOfCol" },
                { "row": 0, "col": 1, "raw": "Руки Вверх — Крошка моя" },
                { "row": 1, "col": 0, "is_free": true }
            ],
            "notes": "Блик"
        });
        let norm = normalize_ocr_payload(&raw, None, None).unwrap();
        assert_eq!(norm["rows"], 2);
        assert_eq!(norm["cols"], 2);
        assert_eq!(norm["cells"].as_array().unwrap().len(), 4);
        assert_eq!(norm["cells"][0]["already_marked"], true);
        assert_eq!(norm["cells"][1]["artist"], "Руки Вверх");
        assert_eq!(norm["cells"][1]["title"], "Крошка моя");
        assert_eq!(norm["cells"][2]["title"], "FREE");
        assert_eq!(norm["cells"][2]["already_marked"], true);
        assert_eq!(norm["cells"][3]["artist"], "Dup");

        // Cover " - " split both with empty and non-empty artist, plus unfilled slots (unplaced.next() == None)
        let no_coord = json!({
            "cells": [
                { "raw": "Queen - Bohemian Rhapsody" },
                { "artist": "KeepArtist", "raw": "Ignored - KeptSong" },
                { "artist": "Кино" }
            ]
        });
        let n2 = normalize_ocr_payload(&no_coord, Some(2), Some(2)).unwrap();
        assert_eq!(n2["cells"][0]["artist"], "Queen");
        assert_eq!(n2["cells"][0]["title"], "Bohemian Rhapsody");
        assert_eq!(n2["cells"][1]["artist"], "KeepArtist");
        assert_eq!(n2["cells"][1]["title"], "KeptSong");
        assert_eq!(n2["cells"][2]["raw"], "Кино");
        assert_eq!(n2["cells"][3]["title"], "");

        let solo = json!({ "cells": [{ "raw": "Батарейка" }, { "title": "SoloTitle" }, { "is_free": true, "raw": "BONUS" }, { "is_free": true, "title": "FREE_TITLE" }] });
        let n3 = normalize_ocr_payload(&solo, Some(2), Some(2)).unwrap();
        assert_eq!(n3["cells"][0]["title"], "Батарейка");
        assert_eq!(n3["cells"][1]["raw"], "SoloTitle");
        assert_eq!(n3["cells"][2]["raw"], "BONUS");
        assert_eq!(n3["cells"][3]["title"], "FREE_TITLE");
    }

    #[test]
    fn test_normalize_ocr_rejects_empty() {
        assert!(
            normalize_ocr_payload(&json!({ "rows": 5, "cols": 5, "cells": [] }), None, None)
                .is_err()
        );
        assert!(normalize_ocr_payload(&json!({}), None, None).is_err());
    }

    async fn spawn_mock_openai(
        mode: &'static str,
    ) -> (
        String,
        Arc<AtomicUsize>,
        tokio::sync::oneshot::Sender<()>,
        tokio::task::JoinHandle<()>,
    ) {
        let hits = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route(
                "/v1/chat/completions",
                post(
                    move |State(cnt): State<Arc<AtomicUsize>>, Json(body): Json<Value>| async move {
                        let n = cnt.fetch_add(1, Ordering::SeqCst);
                        let model = body.get("model").and_then(|v| v.as_str()).unwrap_or("");
                        match mode {
                            "fallback" if n == 0 => (
                                StatusCode::BAD_REQUEST,
                                Json(json!({ "error": { "message": format!("bad {model}") } })),
                            )
                                .into_response(),
                            "plain_err" => (StatusCode::INTERNAL_SERVER_ERROR, "plain server error")
                                .into_response(),
                            "json_no_message" => (
                                StatusCode::BAD_GATEWAY,
                                Json(json!({ "error": {} })),
                            )
                                .into_response(),
                            "json_wrong_shape" => (
                                StatusCode::BAD_GATEWAY,
                                Json(json!({ "other": 123 })),
                            )
                                .into_response(),
                            "json_non_str_message" => (
                                StatusCode::BAD_GATEWAY,
                                Json(json!({ "error": { "message": 123 } })),
                            )
                                .into_response(),
                            "invalid_resp_json" => (StatusCode::OK, "not json at all").into_response(),
                            "empty_choices" => (StatusCode::OK, Json(json!({ "choices": [] }))).into_response(),
                            "bad_content_json" => (
                                StatusCode::OK,
                                Json(json!({ "choices": [{ "message": { "content": "{not json" } }] })),
                            )
                                .into_response(),
                            "non_object_content" => (
                                StatusCode::OK,
                                Json(json!({ "choices": [{ "message": { "content": "[]" } }] })),
                            )
                                .into_response(),
                            "empty_cells_content" => (
                                StatusCode::OK,
                                Json(json!({ "choices": [{ "message": { "content": "{\"cells\":[]}" } }] })),
                            )
                                .into_response(),
                            _ => {
                                let content = json!({
                                    "rows": 2,
                                    "cols": 2,
                                    "cells": [
                                        { "row": 0, "col": 0, "artist": "ABBA", "title": "Dancing Queen" },
                                        { "row": 0, "col": 1, "artist": "Queen", "title": "Radio Ga Ga" },
                                        { "row": 1, "col": 0, "artist": "Кино", "title": "Группа крови" },
                                        { "row": 1, "col": 1, "is_free": true }
                                    ],
                                    "notes": ""
                                })
                                .to_string();
                                (
                                    StatusCode::OK,
                                    Json(json!({ "choices": [{ "message": { "content": content } }] })),
                                )
                                    .into_response()
                            }
                        }
                    },
                ),
            )
            .with_state(hits.clone());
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
        (format!("http://{}", addr), hits, tx, handle)
    }

    use axum::response::IntoResponse;

    #[tokio::test]
    async fn test_scan_bingo_card_mock_openai_flows() {
        let client = reqwest::Client::new();
        let png = make_png(64, 64);

        let mut s = Settings::load();
        s.openai_api_key.clear();
        assert!(scan_bingo_card(&client, &s, &png, None, None)
            .await
            .is_err());

        // Fallback model succeeds after primary 400 JSON error
        let (url, hits, tx, h) = spawn_mock_openai("fallback").await;
        s.openai_api_key = "sk-test".into();
        s.openai_base_url = url;
        s.openai_vision_model = "gpt-4.1".into();
        s.openai_vision_fallback_model = "gpt-4o".into();
        let res = scan_bingo_card(&client, &s, &png, Some(2), Some(2))
            .await
            .unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        assert_eq!(res["model"], "gpt-4o");
        let _ = tx.send(());
        let _ = h.await;

        // Error branches (test fallback == primary deduplication)
        s.openai_vision_fallback_model = "gpt-4.1".into();
        for mode in [
            "plain_err",
            "json_no_message",
            "json_wrong_shape",
            "json_non_str_message",
            "invalid_resp_json",
            "empty_choices",
            "bad_content_json",
            "non_object_content",
            "empty_cells_content",
        ] {
            let (u, _, tx_m, h_m) = spawn_mock_openai(mode).await;
            s.openai_base_url = u;
            assert!(
                scan_bingo_card(&client, &s, &png, None, None)
                    .await
                    .is_err(),
                "mode={mode}"
            );
            let _ = tx_m.send(());
            let _ = h_m.await;
        }

        // Network failure with empty fallback model
        s.openai_vision_fallback_model.clear();
        s.openai_base_url = "http://127.0.0.1:9".into();
        assert!(scan_bingo_card(&client, &s, &png, None, None)
            .await
            .is_err());
    }
}
