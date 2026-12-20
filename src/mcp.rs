use std::io::Write;
use std::sync::Arc;

use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde_json::{json, Value};

use crate::app::AppState;
use crate::config::{get_client_ip, json_error};
use crate::shazam;

const MAX_CARDS: usize = 16;
const MIN_DIM: usize = 2;
const MAX_DIM: usize = 9;
const MAX_SONG_LEN: usize = 150;

pub fn build_rules_text(base_url: &str) -> String {
    let base = base_url.trim_end_matches('/');
    format!(
        "«Музыкальное ЗаеБинго» — музыкальная игра-шоу с бумажными карточками песен.\n\
        • Как играть: вместо чисел на карточке написаны песни (личная карточка 4×9 и командная 5×5). Ведущий/диджей ставит отрывки хитов в случайном порядке — услышали свой трек, отмечайте клетку. Shazam разрешён.\n\
        • Официальные комбинации (4×9 личная, 10 призов): 1) Столбец — «Да, детка!» (4), 2) Центр D2–F3 — «В яблочко!» (3), 3) Ряд — «Бинго!» (2), 4) Всё поле — «Заебинго!» (1).\n\
        • Официальные комбинации (5×5 командная, 3 приза): 1) Обе диагонали (X) — «Аллилуйя!» (2), 2) Всё поле — «Мы вынесли всех!» (1).\n\
        • Подключение MCP: {base}/mcp (инструменты import_cards, check_cards, get_rules, search_shazam, get_lyrics)."
    )
}

fn normalize_official_goal(rows: usize, cols: usize, goal_raw: Option<&str>) -> String {
    let raw = goal_raw.unwrap_or("");
    if rows == 5 && cols == 5 {
        return match raw {
            "full" | "all" => raw.to_string(),
            _ => "cross".to_string(),
        };
    }
    match raw {
        "column" | "center" | "row" | "cross" | "full" | "all" => raw.to_string(),
        _ => "column".to_string(),
    }
}

fn clean_card_name(obj: &serde_json::Map<String, Value>) -> String {
    obj.get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Карточка")
        .chars()
        .take(32)
        .collect()
}

pub fn encode_cards_hash_url(
    cards_input: &Value,
    base_url: &str,
) -> Result<(String, Vec<Value>), String> {
    let Some(arr) = cards_input.as_array() else {
        return Err("Поле cards должно быть массивом карточек.".to_string());
    };
    if arr.is_empty() || arr.len() > MAX_CARDS {
        return Err(format!(
            "Количество карточек должно быть от 1 до {}.",
            MAX_CARDS
        ));
    }

    let mut normalized = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            return Err(format!("Карточка #{} должна быть JSON-объектом.", idx + 1));
        };
        let name = clean_card_name(obj);
        let rows = obj.get("rows").and_then(|v| v.as_u64()).unwrap_or(4) as usize;
        let cols = obj.get("cols").and_then(|v| v.as_u64()).unwrap_or(9) as usize;
        if !(MIN_DIM..=MAX_DIM).contains(&rows) || !(MIN_DIM..=MAX_DIM).contains(&cols) {
            return Err(format!(
                "Размер сетки карточки «{}» должен быть от {}×{} до {}×{}.",
                name, MIN_DIM, MIN_DIM, MAX_DIM, MAX_DIM
            ));
        }

        let Some(songs_val) = obj.get("songs").and_then(|v| v.as_array()) else {
            return Err(format!("У карточки «{}» отсутствует массив songs.", name));
        };
        let size = rows * cols;
        if songs_val.len() > size {
            return Err(format!(
                "У карточки «{}» передано {} песен, а размер поля {} ({}×{}).",
                name,
                songs_val.len(),
                size,
                rows,
                cols
            ));
        }

        let mut songs = Vec::with_capacity(size);
        for s_val in songs_val {
            let s = s_val.as_str().unwrap_or("").trim();
            if s.chars().count() > MAX_SONG_LEN {
                return Err(format!(
                    "Название песни длиннее {} символов в карточке «{}».",
                    MAX_SONG_LEN, name
                ));
            }
            songs.push(s.to_string());
        }
        while songs.len() < size {
            songs.push(String::new());
        }

        let goal = normalize_official_goal(rows, cols, obj.get("goal").and_then(|v| v.as_str()));

        normalized.push(json!({
            "name": name,
            "rows": rows,
            "cols": cols,
            "songs": songs,
            "marks": vec![false; size],
            "goal": goal,
            "pattern": [],
        }));
    }

    let payload_json = serde_json::to_vec(&normalized).expect("serialize normalized cards");
    let mut enc = GzEncoder::new(Vec::new(), Compression::best());
    enc.write_all(&payload_json).expect("gzip write");
    let gz = enc.finish().expect("gzip finish");
    if gz.len() > 48_000 {
        return Err(
            "Слишком большой объём карточек для одной ссылки. Разделите на несколько.".to_string(),
        );
    }
    let url = format!(
        "{}/#cards={}",
        base_url.trim_end_matches('/'),
        URL_SAFE_NO_PAD.encode(&gz)
    );
    Ok((url, normalized))
}

fn normalize_match_text(raw: &str) -> String {
    raw.to_lowercase()
        .replace('ё', "е")
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_free_label(raw: &str) -> bool {
    matches!(
        raw.trim().to_lowercase().as_str(),
        "free" | "свободно" | "бонус" | "star" | "пусто"
    )
}

fn eval_goal_sets(rows: usize, cols: usize, goal: &str) -> Vec<(String, Vec<usize>)> {
    match goal {
        "row" => (0..rows)
            .map(|r| {
                (
                    format!("Ряд {}", r + 1),
                    (0..cols).map(|c| r * cols + c).collect(),
                )
            })
            .collect(),
        "center" => {
            if rows >= 3 && cols >= 6 {
                vec![(
                    "Центр D2–F3".to_string(),
                    vec![
                        cols + 3,
                        cols + 4,
                        cols + 5,
                        2 * cols + 3,
                        2 * cols + 4,
                        2 * cols + 5,
                    ],
                )]
            } else {
                Vec::new()
            }
        }
        "cross" => {
            if rows == cols {
                let indices: Vec<usize> = (0..rows * cols)
                    .filter(|&i| {
                        let r = i / cols;
                        let c = i % cols;
                        r == c || r + c == cols - 1
                    })
                    .collect();
                vec![("Обе диагонали (Аллилуйя!)".to_string(), indices)]
            } else {
                Vec::new()
            }
        }
        "all" | "full" => vec![("Всё поле".to_string(), (0..rows * cols).collect())],
        _ => (0..cols)
            .map(|c| {
                (
                    format!("Столбец {}", c + 1),
                    (0..rows).map(|r| r * cols + c).collect(),
                )
            })
            .collect(),
    }
}

struct ParsedCheckCard {
    name: String,
    rows: usize,
    cols: usize,
    songs: Vec<String>,
    marks: Vec<bool>,
    goal: String,
}

fn parse_card_for_check(idx: usize, item: &Value) -> Result<ParsedCheckCard, String> {
    let Some(obj) = item.as_object() else {
        return Err(format!("Карточка #{} должна быть JSON-объектом.", idx + 1));
    };
    let name = clean_card_name(obj);

    let (rows, cols, songs) = if let Some(grid) = obj.get("grid").and_then(|v| v.as_array()) {
        let r = grid.len();
        let c = grid
            .first()
            .and_then(|row| row.as_array())
            .map(Vec::len)
            .unwrap_or(0);
        if !(MIN_DIM..=MAX_DIM).contains(&r) || !(MIN_DIM..=MAX_DIM).contains(&c) {
            return Err(format!(
                "Размер сетки карточки «{}» должен быть от 2×2 до 9×9.",
                name
            ));
        }
        let mut flat = Vec::with_capacity(r * c);
        for row_val in grid {
            let Some(row_arr) = row_val.as_array() else {
                return Err(format!("Строка сетки в «{}» должна быть массивом.", name));
            };
            if row_arr.len() != c {
                return Err(format!(
                    "Сетка карточки «{}» должна быть прямоугольной.",
                    name
                ));
            }
            for cell in row_arr {
                let s = cell.as_str().unwrap_or("").trim();
                if s.chars().count() > MAX_SONG_LEN {
                    return Err(format!(
                        "Песня длиннее {} символов в карточке «{}».",
                        MAX_SONG_LEN, name
                    ));
                }
                flat.push(s.to_string());
            }
        }
        (r, c, flat)
    } else {
        let r = obj.get("rows").and_then(|v| v.as_u64()).unwrap_or(4) as usize;
        let c = obj.get("cols").and_then(|v| v.as_u64()).unwrap_or(9) as usize;
        if !(MIN_DIM..=MAX_DIM).contains(&r) || !(MIN_DIM..=MAX_DIM).contains(&c) {
            return Err(format!(
                "Размер сетки карточки «{}» должен быть от 2×2 до 9×9.",
                name
            ));
        }
        let Some(songs_val) = obj.get("songs").and_then(|v| v.as_array()) else {
            return Err(format!("У карточки «{}» укажите grid или songs.", name));
        };
        let size = r * c;
        if songs_val.len() > size {
            return Err(format!("У карточки «{}» слишком много песен.", name));
        }
        let mut flat: Vec<String> = songs_val
            .iter()
            .map(|v| v.as_str().unwrap_or("").trim().to_string())
            .collect();
        if flat.iter().any(|s| s.chars().count() > MAX_SONG_LEN) {
            return Err(format!(
                "Песня длиннее {} символов в карточке «{}».",
                MAX_SONG_LEN, name
            ));
        }
        while flat.len() < size {
            flat.push(String::new());
        }
        (r, c, flat)
    };

    let size = rows * cols;
    let mut marks: Vec<bool> = songs.iter().map(|s| is_free_label(s)).collect();
    if let Some(marked_arr) = obj.get("marked").and_then(|v| v.as_array()) {
        for val in marked_arr {
            if let Some(pos) = val.as_u64() {
                let p = pos as usize;
                if (1..=size).contains(&p) {
                    marks[p - 1] = true;
                }
            }
        }
    }
    if let Some(bool_arr) = obj.get("marks").and_then(|v| v.as_array()) {
        for (i, val) in bool_arr.iter().take(size).enumerate() {
            if val.as_bool() == Some(true) {
                marks[i] = true;
            }
        }
    }

    let goal = normalize_official_goal(rows, cols, obj.get("goal").and_then(|v| v.as_str()));

    Ok(ParsedCheckCard {
        name,
        rows,
        cols,
        songs,
        marks,
        goal,
    })
}

pub fn check_cards_logic(args: &Value) -> Result<Value, String> {
    let Some(cards_arr) = args.get("cards").and_then(|v| v.as_array()) else {
        return Err("Поле cards должно быть массивом карточек.".to_string());
    };
    if cards_arr.is_empty() || cards_arr.len() > MAX_CARDS {
        return Err(format!(
            "Количество карточек должно быть от 1 до {}.",
            MAX_CARDS
        ));
    }

    let mut parsed = Vec::with_capacity(cards_arr.len());
    for (idx, item) in cards_arr.iter().enumerate() {
        parsed.push(parse_card_for_check(idx, item)?);
    }

    let q_norm = args
        .get("query")
        .and_then(|v| v.as_str())
        .map(normalize_match_text)
        .unwrap_or_default();

    let mut matches = Vec::new();
    let mut progress = Vec::with_capacity(parsed.len());

    for (card_idx, card) in parsed.iter().enumerate() {
        if !q_norm.is_empty() {
            for (pos, song) in card.songs.iter().enumerate() {
                if !song.is_empty()
                    && !is_free_label(song)
                    && normalize_match_text(song).contains(&q_norm)
                {
                    matches.push(json!({
                        "card": card_idx + 1,
                        "position": pos + 1,
                        "song": song,
                        "marked": card.marks[pos],
                    }));
                }
            }
        }

        let sets = eval_goal_sets(card.rows, card.cols, &card.goal);
        let mut completed = 0usize;
        let mut best_name: Option<String> = None;
        let mut best_missing: Vec<usize> = Vec::new();

        for (label, idxs) in &sets {
            let missing: Vec<usize> = idxs.iter().copied().filter(|&i| !card.marks[i]).collect();
            if missing.is_empty() {
                completed += 1;
            }
            let replace = match &best_name {
                None => true,
                Some(_) => missing.len() < best_missing.len(),
            };
            if replace {
                best_name = Some(label.clone());
                best_missing = missing;
            }
        }

        let won = !sets.is_empty() && completed >= 1;
        let missing_json: Vec<Value> = best_missing
            .iter()
            .map(|&i| {
                json!({
                    "position": i + 1,
                    "song": card.songs[i],
                })
            })
            .collect();

        progress.push(json!({
            "card": card_idx + 1,
            "name": card.name,
            "won": won,
            "nearest": best_name,
            "missing": missing_json,
        }));
    }

    Ok(json!({
        "matches": matches,
        "progress": progress,
    }))
}

fn tools_schema() -> Value {
    json!([
        {
            "name": "import_cards",
            "description": "Создаёт компактную ссылку #cards=... для мгновенного открытия распознанных или набранных карточек ЗаеБинго (4×9 личная, 5×5 командная).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "cards": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 16,
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string" },
                                "rows": { "type": "integer", "minimum": 2, "maximum": 9 },
                                "cols": { "type": "integer", "minimum": 2, "maximum": 9 },
                                "songs": { "type": "array", "items": { "type": "string" } },
                                "goal": { "type": "string", "enum": ["column", "center", "row", "cross", "full"] }
                            },
                            "required": ["name", "rows", "cols", "songs"]
                        }
                    }
                },
                "required": ["cards"]
            }
        },
        {
            "name": "check_cards",
            "description": "Ищет песню по карточкам и вычисляет ближайшую официальную комбинацию ЗаеБинго (4×9: column, center, row, full; командная 5×5: cross — «Аллилуйя!» и full — «Мы вынесли всех!»).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "cards": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 16,
                        "items": { "type": "object" }
                    },
                    "query": { "type": "string" }
                },
                "required": ["cards"]
            }
        },
        {
            "name": "get_rules",
            "description": "Возвращает официальные правила ЗаеБинго для личного (4×9) и командного (5×5) бланков.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "search_shazam",
            "description": "Ищет трек по названию, исполнителю или строчке текста (iTunes + LRCLIB).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "mode": { "type": "string", "enum": ["all", "track", "lyrics"] },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 20 }
                },
                "required": ["query"]
            }
        },
        {
            "name": "get_lyrics",
            "description": "Получает полный текст песни (и синхронизированный LRC, если доступен).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "artist": { "type": "string" },
                    "title": { "type": "string" }
                },
                "required": ["title"]
            }
        }
    ])
}

fn rpc_ok(id: Value, result: Value) -> Response {
    Json(json!({ "jsonrpc": "2.0", "id": id, "result": result })).into_response()
}

fn rpc_err(id: Value, code: i64, message: impl Into<String>) -> Response {
    Json(json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message.into() }
    }))
    .into_response()
}

pub async fn handle_mcp_get() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST")],
        "Method Not Allowed",
    )
        .into_response()
}

pub async fn handle_mcp_post(
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<Value>,
) -> Response {
    let ip = get_client_ip(addr, &headers);
    if !state.limiter.check_and_record("mcp", &ip, 60, 600) {
        return json_error(StatusCode::TOO_MANY_REQUESTS, "Слишком много MCP-запросов.");
    }

    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let id = req.get("id").cloned().unwrap_or(Value::Null);

    match method {
        "initialize" => rpc_ok(
            id,
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "zaebingo", "version": "1.0.0" },
            }),
        ),
        "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
        "ping" => rpc_ok(id, json!({})),
        "tools/list" => rpc_ok(id, json!({ "tools": tools_schema() })),
        "tools/call" => {
            let tool_name = req
                .pointer("/params/name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let args = req
                .pointer("/params/arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            match tool_name {
                "get_rules" => rpc_ok(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": build_rules_text(&state.settings.public_base_url) }]
                    }),
                ),
                "import_cards" => {
                    let cards_val = args.get("cards").cloned().unwrap_or(Value::Null);
                    match encode_cards_hash_url(&cards_val, &state.settings.public_base_url) {
                        Ok((url, norm)) => rpc_ok(
                            id,
                            json!({
                                "content": [{
                                    "type": "text",
                                    "text": format!("Готово! Откройте ссылку для импорта {} карт(ы):\n{}", norm.len(), url)
                                }],
                                "structuredContent": { "url": url, "count": norm.len() }
                            }),
                        ),
                        Err(msg) => rpc_err(id, -32602, msg),
                    }
                }
                "check_cards" => match check_cards_logic(&args) {
                    Ok(res) => {
                        let pretty =
                            serde_json::to_string_pretty(&res).expect("serialize check result");
                        rpc_ok(
                            id,
                            json!({
                                "content": [{ "type": "text", "text": pretty }],
                                "structuredContent": res
                            }),
                        )
                    }
                    Err(msg) => rpc_err(id, -32602, msg),
                },
                "search_shazam" => {
                    let q = args
                        .get("query")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    if q.is_empty() {
                        return rpc_err(id, -32602, "Параметр query обязателен.");
                    }
                    let mode = args.get("mode").and_then(|v| v.as_str()).unwrap_or("all");
                    let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(8) as usize;
                    let res =
                        shazam::search_tracks(&state.http, &state.settings, q, mode, limit).await;
                    let pretty =
                        serde_json::to_string_pretty(&res).expect("serialize search result");
                    rpc_ok(
                        id,
                        json!({
                            "content": [{ "type": "text", "text": pretty }],
                            "structuredContent": res
                        }),
                    )
                }
                "get_lyrics" => {
                    let title = args
                        .get("title")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    if title.is_empty() {
                        return rpc_err(id, -32602, "Параметр title обязателен.");
                    }
                    let artist = args.get("artist").and_then(|v| v.as_str()).unwrap_or("");
                    let res =
                        shazam::fetch_lyrics(&state.http, &state.settings, artist, title, 7).await;
                    let pretty =
                        serde_json::to_string_pretty(&res).expect("serialize lyrics result");
                    rpc_ok(
                        id,
                        json!({
                            "content": [{ "type": "text", "text": pretty }],
                            "structuredContent": res
                        }),
                    )
                }
                _ => rpc_err(id, -32602, format!("Неизвестный инструмент: {}", tool_name)),
            }
        }
        _ => rpc_err(id, -32601, format!("Метод не найден: {}", method)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::io::Read;

    #[test]
    fn test_encode_cards_hash_url_validations_and_roundtrip() {
        let base = "https://example.com";
        assert!(encode_cards_hash_url(&json!("not-array"), base).is_err());
        assert!(encode_cards_hash_url(&json!([]), base).is_err());
        assert!(encode_cards_hash_url(&Value::Array(vec![json!({}); 17]), base).is_err());
        assert!(encode_cards_hash_url(&json!([1]), base).is_err());
        assert!(encode_cards_hash_url(
            &json!([{ "name": "Bad", "rows": 1, "cols": 5, "songs": [] }]),
            base
        )
        .is_err());
        assert!(encode_cards_hash_url(
            &json!([{ "name": "BadCols", "rows": 4, "cols": 10, "songs": [] }]),
            base
        )
        .is_err());
        assert!(
            encode_cards_hash_url(&json!([{ "name": "NoSongs", "rows": 2, "cols": 2 }]), base)
                .is_err()
        );
        assert!(encode_cards_hash_url(
            &json!([{ "name": "TooMany", "rows": 2, "cols": 2, "songs": ["1","2","3","4","5"] }]),
            base
        )
        .is_err());

        let long_title = "x".repeat(151);
        assert!(encode_cards_hash_url(
            &json!([{ "name": "Long", "rows": 2, "cols": 2, "songs": [long_title] }]),
            base
        )
        .is_err());

        let mut rng: u64 = 0x9e37_79b9_7f4a_7c15;
        let huge_cards: Vec<Value> = (0..16)
            .map(|c| {
                let songs: Vec<String> = (0..81)
                    .map(|_| {
                        let mut s = String::with_capacity(140);
                        for _ in 0..140 {
                            rng = rng
                                .wrapping_mul(6364136223846793005)
                                .wrapping_add(1442695040888963407);
                            let ch = (((rng >> 32) % 90) as u8) + b'#';
                            s.push(ch as char);
                        }
                        s
                    })
                    .collect();
                json!({ "name": format!("C{c}"), "rows": 9, "cols": 9, "songs": songs })
            })
            .collect();
        assert!(encode_cards_hash_url(&Value::Array(huge_cards), base).is_err());

        let (url, norm) = encode_cards_hash_url(
            &json!([
                {
                    "name": "Личная",
                    "rows": 4,
                    "cols": 9,
                    "songs": ["ABBA - Dancing Queen", "Кино - Группа крови", "FREE"],
                    "goal": "center"
                },
                {
                    "name": "Командная",
                    "rows": 5,
                    "cols": 5,
                    "songs": ["Song 1"],
                    "goal": "unknown_goal"
                },
                {
                    "name": "Запасная",
                    "rows": 4,
                    "cols": 9,
                    "songs": ["Song 2"],
                    "goal": "unknown_goal"
                },
                {
                    "name": "Командная Всё",
                    "rows": 5,
                    "cols": 5,
                    "songs": ["Song 3"],
                    "goal": "full"
                },
                {
                    "name": "Прямоуг 5x4",
                    "rows": 5,
                    "cols": 4,
                    "songs": ["Song 4"],
                    "goal": "unknown_goal"
                }
            ]),
            "https://example.com/",
        )
        .unwrap();
        assert!(url.starts_with("https://example.com/#cards="));
        assert_eq!(norm[0]["songs"].as_array().unwrap().len(), 36);
        assert_eq!(norm[0]["goal"], "center");
        assert_eq!(norm[1]["goal"], "cross");
        assert_eq!(norm[2]["goal"], "column");
        assert_eq!(norm[3]["goal"], "full");
        assert_eq!(norm[4]["goal"], "column");

        let b64 = url.strip_prefix("https://example.com/#cards=").unwrap();
        let gz = URL_SAFE_NO_PAD.decode(b64).unwrap();
        let mut dec = GzDecoder::new(&gz[..]);
        let mut plain = String::new();
        dec.read_to_string(&mut plain).unwrap();
        let parsed: Value = serde_json::from_str(&plain).unwrap();
        assert_eq!(parsed[0]["name"], "Личная");
    }

    #[test]
    fn test_check_cards_official_goals_and_validations() {
        assert!(check_cards_logic(&json!({})).is_err());
        assert!(check_cards_logic(&json!({ "cards": [] })).is_err());
        assert!(check_cards_logic(&json!({ "cards": vec![json!({}); 17] })).is_err());
        assert!(check_cards_logic(&json!({ "cards": [1] })).is_err());
        assert!(
            check_cards_logic(&json!({ "cards": [{ "name": "BadGrid", "grid": [["a"]] }] }))
                .is_err()
        );
        assert!(check_cards_logic(
            &json!({ "cards": [{ "name": "BadGridCol", "grid": [["a"], ["b"]] }] })
        )
        .is_err());
        assert!(check_cards_logic(
            &json!({ "cards": [{ "name": "BadRow", "grid": [["a", "b"], 1] }] })
        )
        .is_err());
        assert!(check_cards_logic(
            &json!({ "cards": [{ "name": "Ragged", "grid": [["a", "b"], ["c", "d", "e"]] }] })
        )
        .is_err());
        assert!(check_cards_logic(
            &json!({ "cards": [{ "name": "LongG", "grid": [["x".repeat(151), "b"], ["c", "d"]] }] })
        )
        .is_err());
        assert!(check_cards_logic(
            &json!({ "cards": [{ "name": "BadDim", "rows": 1, "cols": 5, "songs": [] }] })
        )
        .is_err());
        assert!(check_cards_logic(
            &json!({ "cards": [{ "name": "BadSongCol", "rows": 4, "cols": 10, "songs": [] }] })
        )
        .is_err());
        assert!(check_cards_logic(
            &json!({ "cards": [{ "name": "NoSongs", "rows": 2, "cols": 2 }] })
        )
        .is_err());
        assert!(check_cards_logic(&json!({ "cards": [{ "name": "TooMany", "rows": 2, "cols": 2, "songs": ["1","2","3","4","5"] }] })).is_err());
        assert!(check_cards_logic(&json!({ "cards": [{ "name": "LongS", "rows": 2, "cols": 2, "songs": ["y".repeat(151)] }] })).is_err());

        let res = check_cards_logic(&json!({
            "query": "ёлка!",
            "cards": [
                {
                    "name": "Столбец",
                    "grid": [
                        ["Ёлка — Прованс", "ABBA - Dancing Queen"],
                        ["Кино - Группа крови", "Свободно"]
                    ],
                    "marked": [2, 99, "skip"],
                    "goal": "column"
                },
                {
                    "name": "Список",
                    "rows": 5,
                    "cols": 5,
                    "songs": ["Жуки — Батарейка"],
                    "marks": [true, false]
                }
            ]
        }))
        .unwrap();
        assert_eq!(res["matches"].as_array().unwrap().len(), 1);
        assert_eq!(res["matches"][0]["position"], 1);
        assert_eq!(res["matches"][0]["marked"], false);
        assert_eq!(res["progress"][0]["won"], true);
        assert_eq!(res["progress"][1]["won"], false);

        assert_eq!(eval_goal_sets(4, 9, "column").len(), 9);
        assert_eq!(
            eval_goal_sets(4, 9, "center")[0].1,
            vec![12, 13, 14, 21, 22, 23]
        );
        assert!(eval_goal_sets(2, 2, "center").is_empty());
        assert!(eval_goal_sets(3, 5, "center").is_empty());
        assert_eq!(eval_goal_sets(4, 9, "row").len(), 4);
        let cross = eval_goal_sets(5, 5, "cross");
        assert_eq!(cross.len(), 1);
        assert_eq!(cross[0].1, vec![0, 4, 6, 8, 12, 16, 18, 20, 24]);
        assert!(eval_goal_sets(4, 9, "cross").is_empty());
        assert_eq!(eval_goal_sets(4, 9, "full")[0].1.len(), 36);

        let team_cross_win = check_cards_logic(&json!({
            "cards": [
                {
                    "name": "Командная",
                    "rows": 5,
                    "cols": 5,
                    "songs": (1..=25).map(|n| format!("Song {n}")).collect::<Vec<_>>(),
                    "marked": [1, 5, 7, 9, 13, 17, 19, 21, 25],
                    "goal": "cross"
                },
                {
                    "name": "Командная Всё",
                    "rows": 5,
                    "cols": 5,
                    "songs": (1..=25).map(|n| format!("Track {n}")).collect::<Vec<_>>(),
                    "marked": [1],
                    "goal": "full"
                }
            ]
        }))
        .unwrap();
        assert_eq!(team_cross_win["progress"][0]["won"], true);
        assert_eq!(
            team_cross_win["progress"][0]["nearest"],
            "Обе диагонали (Аллилуйя!)"
        );
        assert_eq!(team_cross_win["progress"][1]["won"], false);
        assert_eq!(team_cross_win["progress"][1]["nearest"], "Всё поле");

        let empty_center = check_cards_logic(&json!({
            "cards": [{
                "name": "Маленькая",
                "rows": 2,
                "cols": 3,
                "songs": ["A", "B", "C", "D", "E", "F"],
                "goal": "center"
            }]
        }))
        .unwrap();
        assert_eq!(empty_center["progress"][0]["won"], false);
        assert_eq!(empty_center["progress"][0]["nearest"], Value::Null);
    }

    #[test]
    fn test_rules_and_tools_schema() {
        let rules = build_rules_text("https://example.com/");
        assert!(rules.contains("Да, детка!"));
        assert!(rules.contains("Обе диагонали (X)"));
        assert!(rules.contains("Аллилуйя!"));
        assert!(rules.contains("https://example.com/mcp"));
        assert_eq!(tools_schema().as_array().unwrap().len(), 5);
    }
}
