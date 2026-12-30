use std::f32::consts::PI;
use std::io::{Cursor, Read};
use std::sync::Arc;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use flate2::read::GzDecoder;
use image::{ImageFormat, Rgb, RgbImage};
use serde_json::{json, Value};

use zb_server::config::{verify_pin_value, SlidingWindowRateLimiter};
use zb_server::mcp::{check_cards_logic, encode_cards_hash_url};
use zb_server::ocr::prepare_jpeg;
use zb_server::shazam::percent_encode;
use zb_server::signature::{duration_ms, generate_signature};

const SAMPLE_RATE_HZ: f32 = 16_000.0;

fn pulsed_multitone(duration_sec: usize) -> Vec<i16> {
    let total = duration_sec * (SAMPLE_RATE_HZ as usize);
    let freqs = [350.0_f32, 700.0_f32, 1600.0_f32, 3200.0_f32];
    (0..total)
        .map(|i| {
            let t = i as f32 / SAMPLE_RATE_HZ;
            let env = if (i / 3200).is_multiple_of(2) {
                1.0
            } else {
                0.1
            };
            let sum: f32 = freqs.iter().map(|&f| (2.0 * PI * f * t).sin()).sum::<f32>() / 4.0;
            (sum * env * 22_000.0) as i16
        })
        .collect()
}

fn filled_songs(size: usize) -> Vec<String> {
    (0..size).map(|i| format!("Track {i}")).collect()
}

fn rule_entry<'a>(result: &'a Value, rule_id: &str) -> &'a Value {
    result["progress"][0]["by_rule"]
        .as_array()
        .expect("by_rule array")
        .iter()
        .find(|item| item["rule"] == rule_id)
        .expect("rule entry")
}

fn make_png(width: u32, height: u32) -> Vec<u8> {
    let mut img = RgbImage::new(width, height);
    for (x, y, pixel) in img.enumerate_pixels_mut() {
        *pixel = Rgb([(x % 256) as u8, (y % 256) as u8, ((x + y) % 256) as u8]);
    }
    let mut out = Vec::new();
    let mut cursor = Cursor::new(&mut out);
    img.write_to(&mut cursor, ImageFormat::Png)
        .expect("encode PNG");
    out
}

#[test]
fn test_signature_determinism_short_inputs_and_multiband_peaks() {
    let prefix = "data:audio/vnd.shazam.sig;base64,";
    for len in [0usize, 128, 2047] {
        let samples = vec![0i16; len];
        let sig = generate_signature(&samples);
        assert!(sig.uri.starts_with(prefix), "bad uri prefix for len={len}");
        assert_eq!(sig.sample_ms, duration_ms(len as u32));
    }

    let pcm = pulsed_multitone(4);
    let sig_a = generate_signature(&pcm);
    let sig_b = generate_signature(&pcm);
    assert_eq!(sig_a.uri, sig_b.uri);
    assert_eq!(sig_a.sample_ms, sig_b.sample_ms);
    assert_eq!(sig_a.sample_ms, 4000);

    let empty_sig = generate_signature(&[]);
    assert!(
        sig_a.uri.len() > empty_sig.uri.len(),
        "pulsed multi-tone should encode peaks beyond empty header"
    );
}

#[test]
fn test_official_4x9_all_columns_rows_center_full_and_blank_cell_invariant() {
    let songs = filled_songs(36);

    // Every single column 0..9 wins `column` («Да, детка!»).
    for col in 0..9 {
        let mut marks = vec![false; 36];
        for row in 0..4 {
            marks[row * 9 + col] = true;
        }
        let res = check_cards_logic(&json!({
            "cards": [{ "name": "P", "rows": 4, "cols": 9, "songs": songs, "marks": marks }]
        }))
        .expect("check column");
        assert_eq!(res["progress"][0]["won"], true);
        assert_eq!(rule_entry(&res, "column")["completed"], 1);
        assert!(res["progress"][0]["active_cries"]
            .as_array()
            .expect("cries")
            .iter()
            .any(|v| v == "Да, детка!"));
    }

    // Every single row 0..4 wins `row` («Бинго!»).
    for row in 0..4 {
        let mut marks = vec![false; 36];
        for col in 0..9 {
            marks[row * 9 + col] = true;
        }
        let res = check_cards_logic(&json!({
            "cards": [{ "name": "P", "rows": 4, "cols": 9, "songs": songs, "marks": marks }]
        }))
        .expect("check row");
        assert_eq!(res["progress"][0]["won"], true);
        assert_eq!(rule_entry(&res, "row")["completed"], 1);
        assert!(res["progress"][0]["active_cries"]
            .as_array()
            .expect("cries")
            .iter()
            .any(|v| v == "Бинго!"));
    }

    // Exact center D2-F3 wins `center`; removing any single cell yields 0 wins and missing_count == 1.
    let center = [12usize, 13, 14, 21, 22, 23];
    let mut center_marks = vec![false; 36];
    for &idx in &center {
        center_marks[idx] = true;
    }
    let res = check_cards_logic(&json!({
        "cards": [{ "name": "P", "rows": 4, "cols": 9, "songs": songs, "marks": center_marks }]
    }))
    .expect("check full center");
    assert_eq!(res["progress"][0]["won"], true);
    assert_eq!(rule_entry(&res, "center")["completed"], 1);
    assert!(res["progress"][0]["active_cries"]
        .as_array()
        .expect("cries")
        .iter()
        .any(|v| v == "В яблочко!"));

    for &drop_idx in &center {
        let mut partial = center_marks.clone();
        partial[drop_idx] = false;
        let res = check_cards_logic(&json!({
            "cards": [{ "name": "P", "rows": 4, "cols": 9, "songs": songs, "marks": partial }]
        }))
        .expect("check partial center");
        assert_eq!(res["progress"][0]["won"], false);
        assert_eq!(rule_entry(&res, "center")["missing_count"], 1);
    }

    // All 36 marked wins `full` («Заебинго!»).
    let res = check_cards_logic(&json!({
        "cards": [{ "name": "P", "rows": 4, "cols": 9, "songs": songs, "marks": vec![true; 36] }]
    }))
    .expect("check full");
    assert_eq!(rule_entry(&res, "full")["completed"], 1);
    assert!(res["progress"][0]["active_cries"]
        .as_array()
        .expect("cries")
        .iter()
        .any(|v| v == "Заебинго!"));

    // Blank-cell invariant: marking a blank cell never completes any rule containing it.
    for blank_idx in 0..36 {
        let mut sparse = songs.clone();
        sparse[blank_idx] = String::new();
        let res = check_cards_logic(&json!({
            "cards": [{ "name": "P", "rows": 4, "cols": 9, "songs": sparse, "marks": vec![true; 36] }]
        }))
        .expect("check blank invariant");
        assert_eq!(rule_entry(&res, "full")["completed"], 0);
        assert_eq!(rule_entry(&res, "full")["missing_count"], 1);
    }
}

#[test]
fn test_official_5x5_team_invariants_and_prize_exhaustion() {
    let songs = filled_songs(25);

    // Individual rows and columns on 5x5 yield 0 wins.
    for r in 0..5 {
        let mut marks = vec![false; 25];
        for c in 0..5 {
            marks[r * 5 + c] = true;
        }
        let res = check_cards_logic(&json!({
            "cards": [{ "name": "T", "rows": 5, "cols": 5, "songs": songs, "marks": marks }]
        }))
        .expect("5x5 row");
        assert_eq!(res["progress"][0]["won"], false);
    }
    for c in 0..5 {
        let mut marks = vec![false; 25];
        for r in 0..5 {
            marks[r * 5 + c] = true;
        }
        let res = check_cards_logic(&json!({
            "cards": [{ "name": "T", "rows": 5, "cols": 5, "songs": songs, "marks": marks }]
        }))
        .expect("5x5 col");
        assert_eq!(res["progress"][0]["won"], false);
    }

    // Both diagonals (X) win `cross` («Аллилуйя!»); dropping any 1 of 9 gives missing_count == 1.
    let cross = [0usize, 4, 6, 8, 12, 16, 18, 20, 24];
    let mut cross_marks = vec![false; 25];
    for &idx in &cross {
        cross_marks[idx] = true;
    }
    let res = check_cards_logic(&json!({
        "cards": [{ "name": "T", "rows": 5, "cols": 5, "songs": songs, "marks": cross_marks }]
    }))
    .expect("5x5 cross");
    assert_eq!(res["progress"][0]["won"], true);
    assert_eq!(rule_entry(&res, "cross")["completed"], 1);

    for &drop_idx in &cross {
        let mut partial = cross_marks.clone();
        partial[drop_idx] = false;
        let res = check_cards_logic(&json!({
            "cards": [{ "name": "T", "rows": 5, "cols": 5, "songs": songs, "marks": partial }]
        }))
        .expect("5x5 partial cross");
        assert_eq!(res["progress"][0]["won"], false);
        assert_eq!(rule_entry(&res, "cross")["missing_count"], 1);
    }

    // All 25 wins `full` («Мы вынесли всех!»).
    let res = check_cards_logic(&json!({
        "cards": [{ "name": "T", "rows": 5, "cols": 5, "songs": songs, "marks": vec![true; 25] }]
    }))
    .expect("5x5 full");
    assert_eq!(rule_entry(&res, "full")["completed"], 1);
    assert!(res["progress"][0]["active_cries"]
        .as_array()
        .expect("cries")
        .iter()
        .any(|v| v == "Мы вынесли всех!"));

    // Exhausting cross slots (10..12) suppresses only `cross`, leaving `full` active.
    let mut prize_marks = vec![false; 13];
    prize_marks[10] = true;
    prize_marks[11] = true;
    let res = check_cards_logic(&json!({
        "cards": [{ "name": "T", "rows": 5, "cols": 5, "songs": songs, "marks": vec![true; 25] }],
        "prize_marks": prize_marks,
    }))
    .expect("5x5 exhausted cross");
    assert_eq!(rule_entry(&res, "cross")["exhausted"], true);
    assert_eq!(rule_entry(&res, "full")["exhausted"], false);
    assert_eq!(
        res["progress"][0]["active_cries"],
        json!(["Мы вынесли всех!"])
    );

    // Exhausting personal 4x9 nominations selectively (0..4, 4..7, 7..9, 9).
    let p_songs = filled_songs(36);
    let mut p_prizes = vec![false; 13];
    for slot in &mut p_prizes[0..4] {
        *slot = true;
    }
    let res = check_cards_logic(&json!({
        "cards": [{ "name": "P", "rows": 4, "cols": 9, "songs": p_songs, "marks": vec![true; 36] }],
        "prize_marks": p_prizes,
    }))
    .expect("4x9 exhausted column");
    assert_eq!(rule_entry(&res, "column")["exhausted"], true);
    assert_eq!(rule_entry(&res, "center")["exhausted"], false);
    assert_eq!(rule_entry(&res, "row")["exhausted"], false);
    assert_eq!(rule_entry(&res, "full")["exhausted"], false);
    let cries = res["progress"][0]["active_cries"]
        .as_array()
        .expect("cries");
    assert_eq!(cries.len(), 3);
}

#[test]
fn test_max_16_cards_roundtrip_and_17_cards_rejected() {
    let cards: Vec<Value> = (0usize..16)
        .map(|i| {
            let (rows, cols) = if i.is_multiple_of(2) { (4, 9) } else { (5, 5) };
            json!({
                "name": format!("Card {i}"),
                "rows": rows,
                "cols": cols,
                "songs": filled_songs(rows * cols),
            })
        })
        .collect();
    let cards_val = Value::Array(cards.clone());

    let (url, normalized) =
        encode_cards_hash_url(&cards_val, "https://example.test").expect("encode 16 cards");
    assert_eq!(normalized.len(), 16);

    let encoded = url
        .split_once("#cards=")
        .map(|(_, b)| b)
        .expect("hash payload");
    let gz = URL_SAFE_NO_PAD.decode(encoded).expect("base64url decode");
    let mut decoder = GzDecoder::new(gz.as_slice());
    let mut raw_json = String::new();
    decoder.read_to_string(&mut raw_json).expect("gzip decode");
    let decoded: Value = serde_json::from_str(&raw_json).expect("json parse");
    assert_eq!(decoded.as_array().expect("decoded cards").len(), 16);

    let check = check_cards_logic(&json!({ "cards": normalized, "query": "Track 0" }))
        .expect("check 16 cards");
    assert_eq!(check["progress"].as_array().expect("progress").len(), 16);
    assert_eq!(check["matches"].as_array().expect("matches").len(), 16);

    let mut too_many = cards;
    too_many.push(json!({ "name": "Extra", "rows": 4, "cols": 9, "songs": filled_songs(36) }));
    assert!(encode_cards_hash_url(&Value::Array(too_many), "https://example.test").is_err());
}

#[tokio::test]
async fn test_rate_limiter_concurrent_exact_limit() {
    let limiter = Arc::new(SlidingWindowRateLimiter::new());
    let mut handles = Vec::with_capacity(8);
    for _ in 0..8 {
        let lim = Arc::clone(&limiter);
        handles.push(tokio::spawn(async move {
            let mut allowed = 0usize;
            for _ in 0..10 {
                if lim.check_and_record("stress", "10.0.0.1", 25, 60) {
                    allowed += 1;
                }
            }
            allowed
        }));
    }
    let mut total_allowed = 0usize;
    for h in handles {
        total_allowed += h.await.expect("task join");
    }
    assert_eq!(total_allowed, 25);
    assert!(limiter.is_limited("stress", "10.0.0.1", 25, 60));
}

#[test]
fn test_pin_verify_jpeg_resize_and_percent_encode_invariants() {
    // PIN boundaries
    assert!(verify_pin_value("", ""));
    assert!(verify_pin_value("anything", ""));
    assert!(verify_pin_value("123456", "123456"));
    assert!(!verify_pin_value("12345", "123456"));
    assert!(!verify_pin_value("1234567", "123456"));
    assert!(!verify_pin_value("123456", "123457"));
    assert!(verify_pin_value("пин-🔑", "пин-🔑"));
    assert!(!verify_pin_value("пин-🔒", "пин-🔑"));

    // JPEG resize invariants (MAX_IMAGE_SIDE = 2048)
    let landscape_png = make_png(2100, 1050);
    let (jpg_l, w_l, h_l) = prepare_jpeg(&landscape_png).expect("landscape resize");
    assert_eq!(&jpg_l[..2], &[0xFF, 0xD8]);
    assert_eq!(&jpg_l[jpg_l.len() - 2..], &[0xFF, 0xD9]);
    assert_eq!((w_l, h_l), (2048, 1024));

    let portrait_png = make_png(1050, 2100);
    let (jpg_p, w_p, h_p) = prepare_jpeg(&portrait_png).expect("portrait resize");
    assert_eq!(&jpg_p[..2], &[0xFF, 0xD8]);
    assert_eq!(&jpg_p[jpg_p.len() - 2..], &[0xFF, 0xD9]);
    assert_eq!((w_p, h_p), (1024, 2048));

    // percent_encode RFC 3986 unreserved & UTF-8 bytes
    let unreserved = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~";
    assert_eq!(percent_encode(unreserved), unreserved);
    assert_eq!(percent_encode("A B&C"), "A+B%26C");
    assert_eq!(percent_encode("Кино"), "%D0%9A%D0%B8%D0%BD%D0%BE");
}
