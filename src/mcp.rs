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
const PRIZE_COUNT: usize = 13;

struct PrizeRuleSpec {
    id: &'static str,
    label: &'static str,
    cry: &'static str,
    slot_start: usize,
    slot_count: usize,
}

const PERSONAL_PRIZE_SPECS: [PrizeRuleSpec; 4] = [
    PrizeRuleSpec {
        id: "column",
        label: "Столбец",
        cry: "Да, детка!",
        slot_start: 0,
        slot_count: 4,
    },
    PrizeRuleSpec {
        id: "center",
        label: "Центр D2–F3",
        cry: "В яблочко!",
        slot_start: 4,
        slot_count: 3,
    },
    PrizeRuleSpec {
        id: "row",
        label: "Ряд",
        cry: "Бинго!",
        slot_start: 7,
        slot_count: 2,
    },
    PrizeRuleSpec {
        id: "full",
        label: "Всё поле",
        cry: "Заебинго!",
        slot_start: 9,
        slot_count: 1,
    },
];

const TEAM_PRIZE_SPECS: [PrizeRuleSpec; 2] = [
    PrizeRuleSpec {
        id: "cross",
        label: "Обе диагонали (X)",
        cry: "Аллилуйя!",
        slot_start: 10,
        slot_count: 2,
    },
    PrizeRuleSpec {
        id: "full",
        label: "Всё поле",
        cry: "Мы вынесли всех!",
        slot_start: 12,
        slot_count: 1,
    },
];

pub fn build_rules_text(base_url: &str) -> String {
    let base = base_url.trim_end_matches('/');
    format!(
        "«Музыкальное ЗаеБинго» — музыкальная игра-шоу с личными (4×9) и командными (5×5) бланками песен.\n\
        • Одновременные цели: в каждом раунде все комбинации бланка участвуют сразу, пока в них есть неразыгранные призы (всего 13 призов: 10 на личных и 3 на командных). Побеждает первый, кто громко крикнул нужную фразу.\n\
        • Пустая клетка никогда не засчитывается (бонусных FREE-клеток нет). Повторяющиеся («общие») песни отмечаются на всех ваших карточках сразу.\n\
        • Личная карточка 4×9 (10 призов): Столбец A–I (4 песни) → «Да, детка!» (4); Центр D2–F3 (6 серых клеток) → «В яблочко!» (3); Ряд 1–4 (9 песен) → «Бинго!» (2); Всё поле (36 песен) → «Заебинго!» (1).\n\
        • Командная карточка 5×5 (3 приза; ряды и столбцы приза не дают): Обе диагонали X (9 серых клеток) → «Аллилуйя!» (2); Всё поле (25 песен) → «Мы вынесли всех!» (1).\n\
        • Подключение MCP: {base}/mcp (инструменты import_cards, check_cards, get_rules, search_shazam, get_lyrics)."
    )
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

        normalized.push(json!({
            "name": name,
            "rows": rows,
            "cols": cols,
            "songs": songs,
            "marks": vec![false; size],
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

fn cell_coord_label(idx: usize, cols: usize) -> String {
    let col = (b'A' + (idx % cols) as u8) as char;
    let row = idx / cols + 1;
    format!("{}{}", col, row)
}

fn eval_rule_lines(rows: usize, cols: usize, rule_id: &str) -> Vec<(String, Vec<usize>)> {
    match rule_id {
        "column" => (0..cols)
            .map(|c| {
                (
                    format!("Столбец {}", (b'A' + c as u8) as char),
                    (0..rows).map(|r| r * cols + c).collect(),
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
        "row" => (0..rows)
            .map(|r| {
                (
                    format!("Ряд {}", r + 1),
                    (0..cols).map(|c| r * cols + c).collect(),
                )
            })
            .collect(),
        "cross" => vec![(
            "Обе диагонали (X)".to_string(),
            (0..rows * cols)
                .filter(|&i| {
                    let r = i / cols;
                    let c = i % cols;
                    r == c || r + c == cols - 1
                })
                .collect(),
        )],
        _ => vec![("Всё поле".to_string(), (0..rows * cols).collect())],
    }
}

struct ParsedCheckCard {
    name: String,
    rows: usize,
    cols: usize,
    songs: Vec<String>,
    marks: Vec<bool>,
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
    let mut marks = vec![false; size];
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

    Ok(ParsedCheckCard {
        name,
        rows,
        cols,
        songs,
        marks,
    })
}

fn missing_cells_json(card: &ParsedCheckCard, idxs: &[usize]) -> Vec<Value> {
    idxs.iter()
        .map(|&i| {
            json!({
                "position": i + 1,
                "coord": cell_coord_label(i, card.cols),
                "song": card.songs[i],
            })
        })
        .collect()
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

    let mut prize_marks = [false; PRIZE_COUNT];
    if let Some(arr) = args.get("prize_marks").and_then(|v| v.as_array()) {
        for (i, val) in arr.iter().take(PRIZE_COUNT).enumerate() {
            if val.as_bool() == Some(true) {
                prize_marks[i] = true;
            }
        }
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
                if !song.is_empty() && normalize_match_text(song).contains(&q_norm) {
                    matches.push(json!({
                        "card": card_idx + 1,
                        "position": pos + 1,
                        "coord": cell_coord_label(pos, card.cols),
                        "song": song,
                        "marked": card.marks[pos],
                    }));
                }
            }
        }

        let specs: &[PrizeRuleSpec] = if card.rows == 5 && card.cols == 5 {
            &TEAM_PRIZE_SPECS
        } else {
            &PERSONAL_PRIZE_SPECS
        };

        let mut won = false;
        let mut active_cries: Vec<&'static str> = Vec::new();
        let mut by_rule = Vec::with_capacity(specs.len());
        let mut best_active_key: Option<(usize, usize)> = None;
        let mut best_active_label: Option<String> = None;
        let mut best_active_missing: Vec<usize> = Vec::new();

        for spec in specs {
            let lines = eval_rule_lines(card.rows, card.cols, spec.id);
            if lines.is_empty() {
                continue;
            }

            let claimed = prize_marks[spec.slot_start..spec.slot_start + spec.slot_count]
                .iter()
                .filter(|&&b| b)
                .count();
            let remaining = spec.slot_count - claimed;
            let exhausted = remaining == 0;

            let mut completed = 0usize;
            let mut best_rule_key: Option<(usize, usize)> = None;
            let mut best_rule_label = String::new();
            let mut best_rule_missing: Vec<usize> = Vec::new();

            for (label, idxs) in &lines {
                let missing: Vec<usize> = idxs
                    .iter()
                    .copied()
                    .filter(|&i| card.songs[i].trim().is_empty() || !card.marks[i])
                    .collect();
                let blanks = missing
                    .iter()
                    .filter(|&&i| card.songs[i].trim().is_empty())
                    .count();
                if missing.is_empty() {
                    completed += 1;
                }
                let key = (missing.len(), blanks);
                if best_rule_key.is_none_or(|k| key < k) {
                    best_rule_key = Some(key);
                    best_rule_label = label.clone();
                    best_rule_missing = missing.clone();
                }
                if !exhausted && best_active_key.is_none_or(|k| key < k) {
                    best_active_key = Some(key);
                    best_active_label = Some(format!("{} («{}»)", label, spec.cry));
                    best_active_missing = missing;
                }
            }

            if !exhausted && completed >= 1 {
                won = true;
                active_cries.push(spec.cry);
            }

            by_rule.push(json!({
                "rule": spec.id,
                "label": spec.label,
                "cry": spec.cry,
                "prizes_total": spec.slot_count,
                "prizes_remaining": remaining,
                "exhausted": exhausted,
                "completed": completed,
                "nearest": best_rule_label,
                "missing_count": best_rule_missing.len(),
                "missing": missing_cells_json(card, &best_rule_missing),
            }));
        }

        progress.push(json!({
            "card": card_idx + 1,
            "name": card.name,
            "won": won,
            "active_cries": active_cries,
            "nearest": best_active_label,
            "missing": missing_cells_json(card, &best_active_missing),
            "by_rule": by_rule,
        }));
    }

    let prizes: Vec<Value> = PERSONAL_PRIZE_SPECS
        .iter()
        .chain(TEAM_PRIZE_SPECS.iter())
        .map(|spec| {
            let claimed = prize_marks[spec.slot_start..spec.slot_start + spec.slot_count]
                .iter()
                .filter(|&&b| b)
                .count();
            json!({
                "rule": spec.id,
                "label": spec.label,
                "cry": spec.cry,
                "total": spec.slot_count,
                "claimed": claimed,
                "remaining": spec.slot_count - claimed,
            })
        })
        .collect();

    Ok(json!({
        "matches": matches,
        "progress": progress,
        "prizes": prizes,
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
                                "songs": { "type": "array", "items": { "type": "string" } }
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
            "description": "Ищет песню по карточкам и одновременно оценивает все официальные комбинации ЗаеБинго с учётом уже разыгранных призов (4×9: столбец «Да, детка!», центр D2–F3 «В яблочко!», ряд «Бинго!», всё поле «Заебинго!»; 5×5: диагонали X «Аллилуйя!», всё поле «Мы вынесли всех!»).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "cards": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 16,
                        "items": { "type": "object" }
                    },
                    "query": { "type": "string" },
                    "prize_marks": {
                        "type": "array",
                        "maxItems": 13,
                        "items": { "type": "boolean" }
                    }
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
                    "songs": ["ABBA - Dancing Queen", "Кино - Группа крови", "Жуки - Батарейка"]
                },
                {
                    "name": "Командная",
                    "rows": 5,
                    "cols": 5,
                    "songs": ["Song 1"]
                }
            ]),
            "https://example.com/",
        )
        .unwrap();
        assert!(url.starts_with("https://example.com/#cards="));
        assert_eq!(norm[0]["songs"].as_array().unwrap().len(), 36);
        assert_eq!(norm[1]["songs"].as_array().unwrap().len(), 25);

        let b64 = url.strip_prefix("https://example.com/#cards=").unwrap();
        let gz = URL_SAFE_NO_PAD.decode(b64).unwrap();
        let mut dec = GzDecoder::new(&gz[..]);
        let mut plain = String::new();
        dec.read_to_string(&mut plain).unwrap();
        let parsed: Value = serde_json::from_str(&plain).unwrap();
        assert_eq!(parsed[0]["name"], "Личная");
    }

    #[test]
    fn test_check_cards_simultaneous_rules_and_prizes() {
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

        // Blank cell does not count even if marked; column B on 2x2 has blank at pos 4!
        let blank_res = check_cards_logic(&json!({
            "query": "ёлка!",
            "cards": [
                {
                    "name": "С пустой клеткой",
                    "grid": [
                        ["Ёлка — Прованс", "ABBA - Dancing Queen"],
                        ["Кино - Группа крови", ""]
                    ],
                    "marked": [1, 3, 4, 99, "skip"]
                }
            ]
        }))
        .unwrap();
        assert_eq!(blank_res["matches"].as_array().unwrap().len(), 1);
        assert_eq!(blank_res["matches"][0]["coord"], "A1");
        assert_eq!(blank_res["matches"][0]["marked"], true);
        // Column A (A1+A2) is completed -> won! B2 is blank so Row 2 does NOT win even though pos 4 was marked.
        assert_eq!(blank_res["progress"][0]["won"], true);
        assert_eq!(
            blank_res["progress"][0]["active_cries"],
            json!(["Да, детка!"])
        );

        // Search skips empty cell & records unmarked hit, prefers rule with fewer blank missing cells
        let personal_songs: Vec<String> = (1..=36).map(|n| format!("Track {n}")).collect();
        let personal_res = check_cards_logic(&json!({
            "query": "track 2",
            "prize_marks": [true, true, true, true, false, false, false, false, false, false, false, false, false],
            "cards": [
                {
                    "name": "Личная 4x9",
                    "rows": 4,
                    "cols": 9,
                    "songs": personal_songs,
                    // Complete column A (1,10,19,28) AND center D2-F3 (13,14,15,22,23,24)
                    "marked": [1, 10, 19, 28, 13, 14, 15, 22, 23, 24]
                }
            ]
        }))
        .unwrap();
        assert_eq!(personal_res["matches"][0]["marked"], false);
        assert_eq!(personal_res["prizes"][0]["remaining"], 0);
        // Column prizes exhausted -> active_cries only reports "В яблочко!" (not "Да, детка!")
        assert_eq!(
            personal_res["progress"][0]["active_cries"],
            json!(["В яблочко!"])
        );
        assert_eq!(personal_res["progress"][0]["by_rule"][0]["exhausted"], true);

        // Team 5x5 simultaneous cross + all prizes exhausted scenario
        let team_res = check_cards_logic(&json!({
            "prize_marks": [false, false, false, false, false, false, false, false, false, false, true, true, true],
            "cards": [
                {
                    "name": "Командная 5x5",
                    "rows": 5,
                    "cols": 5,
                    "songs": (1..=25).map(|n| format!("Song {n}")).collect::<Vec<_>>(),
                    "marks": (0..25).map(|i| [0, 4, 6, 8, 12, 16, 18, 20, 24].contains(&i)).collect::<Vec<_>>()
                }
            ]
        }))
        .unwrap();
        assert_eq!(team_res["progress"][0]["won"], false);
        assert_eq!(team_res["progress"][0]["nearest"], Value::Null);
        assert_eq!(team_res["progress"][0]["by_rule"][0]["completed"], 1);
        assert_eq!(team_res["progress"][0]["by_rule"][0]["exhausted"], true);

        // Team 5x5 active win + lines helper coverage
        assert_eq!(eval_rule_lines(4, 9, "column").len(), 9);
        assert_eq!(
            eval_rule_lines(4, 9, "center")[0].1,
            vec![12, 13, 14, 21, 22, 23]
        );
        assert!(eval_rule_lines(2, 2, "center").is_empty());
        assert!(eval_rule_lines(3, 5, "center").is_empty());
        assert_eq!(eval_rule_lines(4, 9, "row").len(), 4);
        assert_eq!(
            eval_rule_lines(5, 5, "cross")[0].1,
            vec![0, 4, 6, 8, 12, 16, 18, 20, 24]
        );
        assert_eq!(eval_rule_lines(4, 9, "full")[0].1.len(), 36);

        let team_active = check_cards_logic(&json!({
            "prize_marks": ["skip"],
            "cards": [
                {
                    "name": "Командная",
                    "rows": 5,
                    "cols": 5,
                    "songs": (1..=25).map(|n| format!("T {n}")).collect::<Vec<_>>(),
                    "marked": [1, 5, 7, 9, 13, 17, 19, 21, 25]
                },
                {
                    "name": "Прямоуг 5x4",
                    "rows": 5,
                    "cols": 4,
                    "songs": ["Track Sparse"],
                    "marked": [1]
                }
            ]
        }))
        .unwrap();
        assert_eq!(team_active["progress"][0]["won"], true);
        assert_eq!(
            team_active["progress"][0]["active_cries"],
            json!(["Аллилуйя!"])
        );
        assert_eq!(
            team_active["progress"][0]["nearest"],
            "Обе диагонали (X) («Аллилуйя!»)"
        );
        assert_eq!(team_active["progress"][1]["won"], false);
    }

    #[test]
    fn test_rules_and_tools_schema() {
        let rules = build_rules_text("https://example.com/");
        assert!(rules.contains("Да, детка!"));
        assert!(rules.contains("Обе диагонали X"));
        assert!(rules.contains("Аллилуйя!"));
        assert!(rules.contains("Пустая клетка никогда не засчитывается"));
        assert!(rules.contains("https://example.com/mcp"));
        assert_eq!(tools_schema().as_array().unwrap().len(), 5);
    }
}
