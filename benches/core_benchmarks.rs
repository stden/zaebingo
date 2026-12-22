use std::collections::BTreeMap;
use std::f32::consts::PI;
use std::hint::black_box;
use std::io::Cursor;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use image::{ImageFormat, Rgb, RgbImage};
use serde_json::{json, Value};

use zb_server::config::SlidingWindowRateLimiter;
use zb_server::mcp::{check_cards_logic, encode_cards_hash_url};
use zb_server::ocr::{normalize_ocr_payload, prepare_jpeg};
use zb_server::signature::{encode_fingerprint, generate_signature, FrequencyBand, FrequencyPeak};

const SAMPLE_RATE_HZ: f32 = 16_000.0;

fn make_pulsed_multitone(duration_sec: usize) -> Vec<i16> {
    let total = duration_sec * (SAMPLE_RATE_HZ as usize);
    let freqs = [350.0_f32, 700.0_f32, 1600.0_f32, 3200.0_f32, 4200.0_f32];
    (0..total)
        .map(|i| {
            let t = i as f32 / SAMPLE_RATE_HZ;
            let env = if (i / 4000).is_multiple_of(2) {
                1.0
            } else {
                0.15
            };
            let sum: f32 =
                freqs.iter().map(|&f| (2.0 * PI * f * t).sin()).sum::<f32>() / freqs.len() as f32;
            (sum * env * 22_000.0) as i16
        })
        .collect()
}

fn make_synthetic_peaks() -> BTreeMap<FrequencyBand, Vec<FrequencyPeak>> {
    let bands = [
        FrequencyBand::Hz250To520,
        FrequencyBand::Hz520To1450,
        FrequencyBand::Hz1450To3500,
        FrequencyBand::Hz3500To5500,
    ];
    let mut map = BTreeMap::new();
    for (band_idx, band) in bands.into_iter().enumerate() {
        let peaks = (0..24)
            .map(|i| FrequencyPeak {
                frame: i * 11,
                magnitude: 1200 + (i as u16) * 17 + (band_idx as u16) * 100,
                refined_bin: 80 + (i as u16) * 31 + (band_idx as u16) * 200,
            })
            .collect();
        map.insert(band, peaks);
    }
    map
}

fn make_songs(count: usize, card_idx: usize) -> Vec<String> {
    let base = [
        "ABBA — Dancing Queen",
        "Queen — Bohemian Rhapsody",
        "Кино — Группа крови",
        "A-ha — Take On Me",
        "Звери — Районы-кварталы",
        "Michael Jackson — Billie Jean",
        "Daft Punk — Get Lucky",
        "Руки Вверх — 18 мне уже",
        "The Weeknd — Blinding Lights",
        "Мумий Тролль — Владивосток 2000",
    ];
    (0..count)
        .map(|i| {
            let pick = base[(i + card_idx) % base.len()];
            if i.is_multiple_of(7) {
                pick.to_string()
            } else {
                format!("{pick} #{card_idx}-{i}")
            }
        })
        .collect()
}

fn make_deck_for_check(card_count: usize) -> Value {
    let mut cards = Vec::with_capacity(card_count);
    for idx in 0..card_count {
        let (rows, cols) = if idx.is_multiple_of(2) {
            (4, 9)
        } else {
            (5, 5)
        };
        let size = rows * cols;
        let songs = make_songs(size, idx);
        let marks: Vec<bool> = (0..size).map(|i| i.is_multiple_of(3)).collect();
        cards.push(json!({
            "name": format!("Card {idx}"),
            "rows": rows,
            "cols": cols,
            "songs": songs,
            "marks": marks,
        }));
    }
    json!({
        "cards": cards,
        "query": "Dancing Queen",
        "prize_marks": [true, true, false, false, true, false, false, false, false, false, true, false, false],
    })
}

fn make_deck_for_url(card_count: usize) -> Value {
    let mut cards = Vec::with_capacity(card_count);
    for idx in 0..card_count {
        let (rows, cols) = if idx.is_multiple_of(2) {
            (4, 9)
        } else {
            (5, 5)
        };
        cards.push(json!({
            "name": format!("Sheet {idx}"),
            "rows": rows,
            "cols": cols,
            "songs": make_songs(rows * cols, idx),
        }));
    }
    Value::Array(cards)
}

fn make_ocr_payload_4x9() -> Value {
    let songs = make_songs(36, 0);
    let cells: Vec<Value> = (0..4)
        .flat_map(|r| {
            let songs = &songs;
            (0..9).map(move |c| {
                let text = &songs[r * 9 + c];
                let (artist, title) = text.split_once(" — ").unwrap_or(("", text.as_str()));
                json!({
                    "row": r + 1,
                    "col": c + 1,
                    "artist": artist,
                    "title": title,
                })
            })
        })
        .collect();
    json!({
        "rows": 4,
        "cols": 9,
        "cells": cells,
    })
}

fn make_large_png(width: u32, height: u32) -> Vec<u8> {
    let mut img = RgbImage::new(width, height);
    for (x, y, pixel) in img.enumerate_pixels_mut() {
        *pixel = Rgb([(x % 256) as u8, (y % 256) as u8, ((x ^ y) % 256) as u8]);
    }
    let mut out = Vec::new();
    let mut cursor = Cursor::new(&mut out);
    img.write_to(&mut cursor, ImageFormat::Png)
        .expect("encode synthetic PNG");
    out
}

fn bench_signature(c: &mut Criterion) {
    let mut group = c.benchmark_group("signature");
    for sec in [3usize, 6, 12] {
        let samples = make_pulsed_multitone(sec);
        group.throughput(Throughput::Elements(samples.len() as u64));
        group.bench_with_input(
            BenchmarkId::new("generate_signature", format!("{sec}s")),
            &samples,
            |b, pcm| {
                b.iter(|| generate_signature(black_box(pcm)));
            },
        );
    }

    let peaks = make_synthetic_peaks();
    group.bench_function("encode_fingerprint", |b| {
        b.iter(|| encode_fingerprint(black_box(96_000), black_box(&peaks)));
    });
    group.finish();
}

fn bench_mcp(c: &mut Criterion) {
    let mut group = c.benchmark_group("mcp");
    for count in [2usize, 16] {
        let check_args = make_deck_for_check(count);
        group.bench_with_input(
            BenchmarkId::new("check_cards_logic", format!("{count}_cards")),
            &check_args,
            |b, args| {
                b.iter(|| check_cards_logic(black_box(args)));
            },
        );

        let url_cards = make_deck_for_url(count);
        group.bench_with_input(
            BenchmarkId::new("encode_cards_hash_url", format!("{count}_cards")),
            &url_cards,
            |b, cards| {
                b.iter(|| {
                    encode_cards_hash_url(black_box(cards), black_box("https://example.test"))
                });
            },
        );
    }
    group.finish();
}

fn bench_ocr(c: &mut Criterion) {
    let mut group = c.benchmark_group("ocr");
    let payload = make_ocr_payload_4x9();
    group.bench_function("normalize_ocr_payload_4x9", |b| {
        b.iter(|| normalize_ocr_payload(black_box(&payload), Some(4), Some(9)));
    });

    let png_bytes = make_large_png(2400, 1800);
    group.sample_size(20);
    group.bench_function("prepare_jpeg_2400x1800", |b| {
        b.iter(|| prepare_jpeg(black_box(&png_bytes)));
    });
    group.finish();
}

fn bench_rate_limiter(c: &mut Criterion) {
    let limiter = SlidingWindowRateLimiter::new();
    let mut counter: u64 = 0;
    c.bench_function("config/rate_limiter_check_and_record", |b| {
        b.iter(|| {
            counter = counter.wrapping_add(1);
            let bucket = if counter.is_multiple_of(2) {
                "ocr"
            } else {
                "shazam"
            };
            limiter.check_and_record(
                black_box(bucket),
                black_box("127.0.0.1"),
                black_box(1_000_000),
                black_box(60),
            )
        });
    });
}

criterion_group!(
    benches,
    bench_signature,
    bench_mcp,
    bench_ocr,
    bench_rate_limiter
);
criterion_main!(benches);
