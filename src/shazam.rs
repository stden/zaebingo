use std::collections::HashSet;
use std::io::Write;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::process::Command;
use uuid::Uuid;

use crate::config::Settings;
use crate::signature;

const USER_AGENT_META: &str = "ZaebingoAssistant/1.0";
const SHAZAM_USER_AGENT: &str = "Dalvik/1.6.0 (Linux; U; Android 4.4.2; GT-N5100 Build/KOT49H)";

pub fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push('+'),
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", b));
            }
        }
    }
    out
}

pub fn build_external_links(
    artist: &str,
    title: &str,
    shazam_url: Option<&str>,
    apple_music_url: Option<&str>,
) -> Value {
    let q = percent_encode(format!("{} {}", artist, title).trim());
    json!({
        "shazam": shazam_url.unwrap_or(&format!("https://www.shazam.com/search/{}", q)),
        "apple_music": apple_music_url.unwrap_or(&format!("https://music.apple.com/search?term={}", q)),
        "spotify": format!("https://open.spotify.com/search/{}", q),
        "youtube": format!("https://www.youtube.com/results?search_query={}", q),
    })
}

pub fn upscale_artwork(url: Option<&str>) -> Option<String> {
    url.map(|u| {
        u.replace("100x100bb.jpg", "600x600bb.jpg")
            .replace("100x100bb.png", "600x600bb.png")
    })
}

pub fn split_plain_lyrics(text: Option<&str>) -> Vec<String> {
    let Some(t) = text else {
        return Vec::new();
    };
    t.lines().map(|ln| ln.trim_end().to_string()).collect()
}

pub fn extract_track_payload(track: &Value) -> Value {
    let track_id = track
        .get("key")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let title = track
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let artist = track
        .get("subtitle")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let images = track.get("images");
    let cover_url = images
        .and_then(|im| {
            im.get("coverarthq")
                .or_else(|| im.get("coverart"))
                .or_else(|| im.get("background"))
        })
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let genre = track
        .get("genres")
        .and_then(|g| g.get("primary"))
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let shazam_url = track.get("url").and_then(|v| v.as_str());
    let mut apple_music_url: Option<&str> = None;
    let mut preview_url: Option<&str> = None;

    if let Some(hub) = track.get("hub") {
        if let Some(actions) = hub.get("actions").and_then(|v| v.as_array()) {
            for act in actions {
                if let Some(uri) = act.get("uri").and_then(|v| v.as_str()) {
                    let is_audio = act.get("type").and_then(|v| v.as_str()) == Some("uri")
                        || uri.contains(".m4a")
                        || uri.contains("audio-ssl.itunes");
                    if is_audio && preview_url.is_none() {
                        preview_url = Some(uri);
                    }
                }
            }
        }
        if let Some(options) = hub.get("options").and_then(|v| v.as_array()) {
            for opt in options {
                if let Some(actions) = opt.get("actions").and_then(|v| v.as_array()) {
                    for act in actions {
                        if let Some(uri) = act.get("uri").and_then(|v| v.as_str()) {
                            if uri.contains("music.apple.com") && apple_music_url.is_none() {
                                apple_music_url = Some(uri);
                            }
                        }
                    }
                }
            }
        }
    }

    let mut album: Option<String> = None;
    let mut label: Option<String> = None;
    let mut year: Option<String> = None;
    let mut lyrics_lines: Vec<String> = Vec::new();
    let mut lyrics_footer: Option<String> = None;

    if let Some(sections) = track.get("sections").and_then(|v| v.as_array()) {
        for sec in sections {
            let stype = sec.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if stype == "SONG" {
                if let Some(meta) = sec.get("metadata").and_then(|v| v.as_array()) {
                    for m in meta {
                        let mt = m
                            .get("title")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_lowercase();
                        let val = m.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                        if val.is_empty() {
                            continue;
                        }
                        match mt.as_str() {
                            "album" => album = Some(val.to_string()),
                            "label" => label = Some(val.to_string()),
                            "released" => year = Some(val.to_string()),
                            _ => {}
                        }
                    }
                }
            } else if stype == "LYRICS" {
                if let Some(lines) = sec.get("text").and_then(|v| v.as_array()) {
                    lyrics_lines = lines
                        .iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect();
                }
                if let Some(footer) = sec.get("footer").and_then(|v| v.as_str()) {
                    lyrics_footer = Some(footer.to_string());
                }
            }
        }
    }

    let has_lyrics = !lyrics_lines.is_empty();
    let isrc = track
        .get("isrc")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    json!({
        "track_id": track_id,
        "title": title,
        "artist": artist,
        "cover_url": cover_url,
        "album": album,
        "year": year,
        "genre": genre,
        "label": label,
        "isrc": isrc,
        "preview_url": preview_url,
        "shazam_url": shazam_url,
        "apple_music_url": apple_music_url,
        "links": build_external_links(&artist, &title, shazam_url, apple_music_url),
        "lyrics": lyrics_lines,
        "lyrics_footer": lyrics_footer,
        "lyrics_source": if has_lyrics { Value::String("shazam".into()) } else { Value::Null },
        "synced_lyrics": Value::Null,
    })
}

pub fn guess_suffix(filename: Option<&str>) -> &'static str {
    let Some(name) = filename else {
        return ".webm";
    };
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("webm") => ".webm",
        Some("mp4") => ".mp4",
        Some("m4a") => ".m4a",
        Some("ogg") => ".ogg",
        Some("wav") => ".wav",
        Some("mp3") => ".mp3",
        Some("aac") => ".aac",
        Some("flac") => ".flac",
        Some("opus") => ".opus",
        _ => ".webm",
    }
}

pub async fn decode_to_pcm_16k_mono(
    settings: &Settings,
    audio_bytes: &[u8],
    filename: Option<&str>,
) -> Result<Vec<i16>, String> {
    let suffix = guess_suffix(filename);
    let tmp_path = std::env::temp_dir().join(format!("zb_in_{}{}", Uuid::new_v4(), suffix));
    let mut f = std::fs::File::create(&tmp_path).expect("create temp audio file");
    f.write_all(audio_bytes).expect("write temp audio file");

    let mut cmd = Command::new(&settings.ffmpeg_bin);
    cmd.stdin(Stdio::null()).args([
        "-nostdin",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        tmp_path.to_str().unwrap(),
        "-ac",
        "1",
        "-ar",
        "16000",
        "-t",
        "12",
        "-f",
        "s16le",
        "-",
    ]);

    let output = tokio::time::timeout(
        Duration::from_secs(settings.ffmpeg_timeout_secs),
        cmd.output(),
    )
    .await;

    let _ = std::fs::remove_file(&tmp_path);

    let out = output
        .map_err(|_| "Тайм-аут конвертации аудио.".to_string())?
        .map_err(|e| format!("Ошибка запуска ffmpeg: {}", e))?;

    let pcm_len = out.stdout.len();
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let brief: String = err.chars().take(180).collect();
        return Err(format!(
            "Не удалось обработать аудиофайл: {}",
            if brief.is_empty() {
                "ошибка декодирования"
            } else {
                &brief
            }
        ));
    }
    if pcm_len < 4096 {
        return Err("Не удалось обработать аудиофайл: пустая запись".to_string());
    }

    let (chunks, _) = out.stdout.as_chunks::<2>();
    let samples: Vec<i16> = chunks.iter().map(|&c| i16::from_le_bytes(c)).collect();
    Ok(samples)
}

pub async fn fetch_lyrics(
    client: &reqwest::Client,
    settings: &Settings,
    artist: &str,
    title: &str,
    timeout_secs: u64,
) -> Value {
    let artist_q = artist.trim();
    let title_q = title.trim();
    if artist_q.is_empty() && title_q.is_empty() {
        return json!({ "found": false, "plain_lyrics": [], "synced_lyrics": null, "source": null });
    }

    let dur = Duration::from_secs(timeout_secs);
    let lrclib_api = format!("{}/api", settings.lrclib_base_url.trim_end_matches('/'));

    if !artist_q.is_empty() && !title_q.is_empty() {
        if let Ok(resp) = client
            .get(format!("{}/get", lrclib_api))
            .header("User-Agent", USER_AGENT_META)
            .query(&[("artist_name", artist_q), ("track_name", title_q)])
            .timeout(dur)
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(item) = resp.json::<Value>().await {
                    let plain =
                        split_plain_lyrics(item.get("plainLyrics").and_then(|v| v.as_str()));
                    let synced = item.get("syncedLyrics").and_then(|v| v.as_str());
                    if !plain.is_empty() || synced.is_some() {
                        return json!({
                            "found": true,
                            "plain_lyrics": plain,
                            "synced_lyrics": synced,
                            "source": "lrclib",
                            "artist": item.get("artistName").and_then(|v| v.as_str()).unwrap_or(artist_q),
                            "title": item.get("trackName").and_then(|v| v.as_str()).unwrap_or(title_q),
                            "album": item.get("albumName").and_then(|v| v.as_str()),
                        });
                    }
                }
            }
        }
    }

    let q = format!("{} {}", artist_q, title_q).trim().to_string();
    if let Ok(resp) = client
        .get(format!("{}/search", lrclib_api))
        .header("User-Agent", USER_AGENT_META)
        .query(&[("q", q.as_str())])
        .timeout(dur)
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(Value::Array(items)) = resp.json::<Value>().await {
                for item in items {
                    let plain =
                        split_plain_lyrics(item.get("plainLyrics").and_then(|v| v.as_str()));
                    let synced = item.get("syncedLyrics").and_then(|v| v.as_str());
                    if !plain.is_empty() || synced.is_some() {
                        return json!({
                            "found": true,
                            "plain_lyrics": plain,
                            "synced_lyrics": synced,
                            "source": "lrclib",
                            "artist": item.get("artistName").and_then(|v| v.as_str()).unwrap_or(artist_q),
                            "title": item.get("trackName").and_then(|v| v.as_str()).unwrap_or(title_q),
                            "album": item.get("albumName").and_then(|v| v.as_str()),
                        });
                    }
                }
            }
        }
    }

    json!({ "found": false, "plain_lyrics": [], "synced_lyrics": null, "source": null })
}

async fn enrich_lyrics_if_missing(
    client: &reqwest::Client,
    settings: &Settings,
    payload: &mut Value,
    timeout_secs: u64,
) {
    let has_lyrics = payload
        .get("lyrics")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    if has_lyrics {
        return;
    }
    let title = payload
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let artist = payload
        .get("artist")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if title.is_empty() {
        return;
    }
    let extra = fetch_lyrics(client, settings, &artist, &title, timeout_secs).await;
    if extra.get("found").and_then(|v| v.as_bool()) == Some(true) {
        let obj = payload.as_object_mut().expect("track payload object");
        obj.insert("lyrics".to_string(), extra["plain_lyrics"].clone());
        obj.insert("synced_lyrics".to_string(), extra["synced_lyrics"].clone());
        obj.insert("lyrics_source".to_string(), json!("lrclib"));
    }
}

pub async fn recognize_audio(
    client: &reqwest::Client,
    settings: &Settings,
    audio_bytes: &[u8],
    filename: Option<&str>,
) -> Result<Value, String> {
    if audio_bytes.len() < 512 {
        return Err("Аудиозапись слишком короткая или пустая.".to_string());
    }

    let samples = decode_to_pcm_16k_mono(settings, audio_bytes, filename).await?;
    let sig = tokio::task::spawn_blocking(move || signature::generate_signature(&samples))
        .await
        .expect("join signature task");

    let uuid1 = Uuid::new_v4().to_string().to_uppercase();
    let uuid2 = Uuid::new_v4().to_string().to_uppercase();
    let base = settings.shazam_base_url.trim_end_matches('/');
    let url = format!(
        "{}/discovery/v5/en-US/US/iphone/-/tag/{}/{}?sync=true&webv3=true&sampling=true&connected=&shazamapiversion=v3&sharehub=true&hubv5minorversion=v5.1&hidelb=true&video=v3",
        base, uuid1, uuid2
    );

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    let body = json!({
        "timezone": "Europe/Tallinn",
        "signature": {
            "uri": sig.uri,
            "samplems": sig.sample_ms,
        },
        "timestamp": ts,
        "context": {},
        "geolocation": {},
    });

    let resp = client
        .post(&url)
        .header("X-Shazam-Platform", "IPHONE")
        .header("X-Shazam-AppVersion", "14.1.0")
        .header("Accept", "*/*")
        .header("Accept-Language", "en-US")
        .header("User-Agent", SHAZAM_USER_AGENT)
        .json(&body)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("Ошибка запроса к Shazam: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Shazam вернул HTTP {}", resp.status().as_u16()));
    }

    let raw: Value = resp
        .json()
        .await
        .map_err(|e| format!("Некорректный ответ от Shazam: {}", e))?;

    let Some(track) = raw.get("track").filter(|t| t.is_object()) else {
        return Ok(json!({ "matched": false, "track": null }));
    };
    let has_title = track
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if !has_title {
        return Ok(json!({ "matched": false, "track": null }));
    }

    let mut payload = extract_track_payload(track);
    enrich_lyrics_if_missing(client, settings, &mut payload, 4).await;
    Ok(json!({ "matched": true, "track": payload }))
}

pub async fn get_track_details(
    client: &reqwest::Client,
    settings: &Settings,
    track_id: &str,
) -> Result<Value, String> {
    let clean = track_id.trim();
    if clean.is_empty() || !clean.chars().all(|c| c.is_ascii_digit()) {
        return Err("Некорректный ID трека Shazam.".to_string());
    }
    let base = settings.shazam_base_url.trim_end_matches('/');
    let url = format!(
        "{}/discovery/v5/en-US/US/iphone/-/track/{}?shazamapiversion=v3&video=v3",
        base, clean
    );
    let resp = client
        .get(&url)
        .header("X-Shazam-Platform", "IPHONE")
        .header("X-Shazam-AppVersion", "14.1.0")
        .header("Accept", "*/*")
        .header("Accept-Language", "en-US")
        .header("User-Agent", SHAZAM_USER_AGENT)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("Ошибка запроса трека Shazam: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Трек не найден (HTTP {}).", resp.status().as_u16()));
    }
    let raw: Value = resp
        .json()
        .await
        .map_err(|e| format!("Ошибка чтения данных трека: {}", e))?;
    let has_title = raw
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if !has_title {
        return Err("Трек не найден в Shazam.".to_string());
    }
    let mut payload = extract_track_payload(&raw);
    enrich_lyrics_if_missing(client, settings, &mut payload, 5).await;
    Ok(payload)
}

fn extract_itunes_item(item: &Value) -> Value {
    let artist = item
        .get("artistName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let title = item
        .get("trackName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let year = item
        .get("releaseDate")
        .and_then(|v| v.as_str())
        .filter(|s| s.len() >= 4 && s[..4].chars().all(|c| c.is_ascii_digit()))
        .map(|s| s[..4].to_string());
    let apple_url = item.get("trackViewUrl").and_then(|v| v.as_str());
    let apple_id = item
        .get("trackId")
        .and_then(|v| v.as_i64())
        .map(|n| n.to_string());

    json!({
        "track_id": null,
        "apple_id": apple_id,
        "title": title,
        "artist": artist,
        "cover_url": upscale_artwork(item.get("artworkUrl100").and_then(|v| v.as_str())),
        "album": item.get("collectionName").and_then(|v| v.as_str()),
        "year": year,
        "genre": item.get("primaryGenreName").and_then(|v| v.as_str()),
        "preview_url": item.get("previewUrl").and_then(|v| v.as_str()),
        "shazam_url": null,
        "apple_music_url": apple_url,
        "links": build_external_links(&artist, &title, None, apple_url),
        "matched_by": "track",
        "lyric_snippet": null,
    })
}

pub fn extract_lyric_snippet(plain_lyrics: &str, query: &str) -> Option<String> {
    let q_low = query.trim().to_lowercase();
    let lines: Vec<&str> = plain_lyrics
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    for ln in &lines {
        if !q_low.is_empty() && ln.to_lowercase().contains(&q_low) {
            return Some(ln.chars().take(140).collect());
        }
    }
    let tokens: Vec<&str> = q_low
        .split_whitespace()
        .filter(|t| t.chars().count() >= 3)
        .collect();
    for ln in &lines {
        let low = ln.to_lowercase();
        if !tokens.is_empty() && tokens.iter().any(|t| low.contains(t)) {
            return Some(ln.chars().take(140).collect());
        }
    }
    lines.first().map(|ln| ln.chars().take(140).collect())
}

async fn itunes_search(
    client: &reqwest::Client,
    settings: &Settings,
    query: &str,
    limit: usize,
) -> Vec<Value> {
    let limit_str = limit.to_string();
    let url = format!("{}/search", settings.itunes_base_url.trim_end_matches('/'));
    for country in ["EE", "US"] {
        let Ok(resp) = client
            .get(&url)
            .header("User-Agent", USER_AGENT_META)
            .query(&[
                ("term", query),
                ("entity", "song"),
                ("limit", limit_str.as_str()),
                ("country", country),
            ])
            .timeout(Duration::from_secs(8))
            .send()
            .await
        else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(data) = resp.json::<Value>().await else {
            continue;
        };
        if let Some(arr) = data.get("results").and_then(|v| v.as_array()) {
            let items: Vec<Value> = arr
                .iter()
                .filter(|it| it.get("trackName").and_then(|v| v.as_str()).is_some())
                .map(extract_itunes_item)
                .collect();
            if !items.is_empty() {
                return items;
            }
        }
    }
    Vec::new()
}

async fn lrclib_search(
    client: &reqwest::Client,
    settings: &Settings,
    query: &str,
    limit: usize,
) -> Vec<Value> {
    let url = format!(
        "{}/api/search",
        settings.lrclib_base_url.trim_end_matches('/')
    );
    let Ok(resp) = client
        .get(&url)
        .header("User-Agent", USER_AGENT_META)
        .query(&[("q", query)])
        .timeout(Duration::from_secs(8))
        .send()
        .await
    else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(Value::Array(items)) = resp.json::<Value>().await else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items.into_iter().take(limit) {
        let title = item
            .get("trackName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if title.is_empty() {
            continue;
        }
        let artist = item
            .get("artistName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let plain = item
            .get("plainLyrics")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let snippet = if plain.is_empty() {
            None
        } else {
            extract_lyric_snippet(plain, query)
        };
        let lyrics_lines = split_plain_lyrics(if plain.is_empty() { None } else { Some(plain) });
        let has_lyrics = !lyrics_lines.is_empty();
        out.push(json!({
            "track_id": null,
            "apple_id": null,
            "title": title,
            "artist": artist,
            "cover_url": null,
            "album": item.get("albumName").and_then(|v| v.as_str()),
            "year": null,
            "genre": null,
            "preview_url": null,
            "shazam_url": null,
            "apple_music_url": null,
            "links": build_external_links(&artist, &title, None, None),
            "matched_by": "lyrics",
            "lyric_snippet": snippet,
            "lyrics": lyrics_lines,
            "lyrics_source": if has_lyrics { Value::String("lrclib".into()) } else { Value::Null },
            "synced_lyrics": item.get("syncedLyrics").and_then(|v| v.as_str()),
        }));
    }
    out
}

pub async fn get_top_charts(
    client: &reqwest::Client,
    settings: &Settings,
    country: &str,
    limit: usize,
) -> Value {
    let country_clean = match country.trim().to_ascii_lowercase().as_str() {
        "ee" | "us" | "gb" | "de" | "fi" | "lv" | "lt" => country.trim().to_ascii_lowercase(),
        _ => "ee".to_string(),
    };
    let limit_clean = limit.clamp(1, 25);
    let url = format!(
        "{}/{}/rss/topsongs/limit={}/json",
        settings.itunes_base_url.trim_end_matches('/'),
        country_clean,
        limit_clean
    );

    let Ok(resp) = client
        .get(&url)
        .header("User-Agent", USER_AGENT_META)
        .timeout(Duration::from_secs(8))
        .send()
        .await
    else {
        return json!({ "country": country_clean, "results": [] });
    };
    if !resp.status().is_success() {
        return json!({ "country": country_clean, "results": [] });
    }
    let Ok(data) = resp.json::<Value>().await else {
        return json!({ "country": country_clean, "results": [] });
    };

    let entries: Vec<&Value> = match data.pointer("/feed/entry") {
        Some(Value::Array(arr)) => arr.iter().collect(),
        Some(obj) if obj.is_object() => vec![obj],
        _ => Vec::new(),
    };

    let results: Vec<Value> = entries
        .into_iter()
        .filter_map(|e| {
            let title = e
                .pointer("/im:name/label")
                .and_then(|v| v.as_str())?
                .trim()
                .to_string();
            let artist = e
                .pointer("/im:artist/label")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let cover_raw = e
                .get("im:image")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.last())
                .and_then(|img| img.get("label"))
                .and_then(|v| v.as_str());
            let cover_url = cover_raw.map(|u| {
                u.replace("170x170bb.png", "600x600bb.png")
                    .replace("170x170bb.jpg", "600x600bb.jpg")
                    .replace("100x100bb.jpg", "600x600bb.jpg")
            });
            let album = e
                .pointer("/im:collection/im:name/label")
                .and_then(|v| v.as_str());
            let year = e
                .pointer("/im:releaseDate/label")
                .and_then(|v| v.as_str())
                .filter(|s| s.len() >= 4 && s[..4].chars().all(|c| c.is_ascii_digit()))
                .map(|s| s[..4].to_string());
            let genre = e
                .pointer("/category/attributes/label")
                .and_then(|v| v.as_str());

            let mut apple_music_url: Option<&str> = None;
            let mut preview_url: Option<&str> = None;
            if let Some(links_arr) = e.get("link").and_then(|v| v.as_array()) {
                for l in links_arr {
                    let rel = l
                        .pointer("/attributes/rel")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let href = l.pointer("/attributes/href").and_then(|v| v.as_str());
                    if rel == "alternate" && apple_music_url.is_none() {
                        apple_music_url = href;
                    } else if rel == "enclosure" && preview_url.is_none() {
                        preview_url = href;
                    }
                }
            }

            Some(json!({
                "track_id": null,
                "title": title,
                "artist": artist,
                "cover_url": cover_url,
                "album": album,
                "year": year,
                "genre": genre,
                "preview_url": preview_url,
                "shazam_url": null,
                "apple_music_url": apple_music_url,
                "links": build_external_links(&artist, &title, None, apple_music_url),
            }))
        })
        .collect();

    json!({ "country": country_clean, "results": results })
}

pub async fn search_tracks(
    client: &reqwest::Client,
    settings: &Settings,
    query: &str,
    mode: &str,
    limit: usize,
) -> Value {
    let q = query.trim();
    if q.is_empty() {
        return json!({ "query": "", "mode": mode, "results": [] });
    }
    let mode_clean = match mode {
        "track" | "lyrics" | "all" => mode,
        _ => "all",
    };
    let limit_clean = limit.clamp(1, 20);

    let (itunes_list, lrclib_list) = match mode_clean {
        "track" => (
            itunes_search(client, settings, q, limit_clean).await,
            Vec::new(),
        ),
        "lyrics" => (
            Vec::new(),
            lrclib_search(client, settings, q, limit_clean).await,
        ),
        _ => tokio::join!(
            itunes_search(client, settings, q, limit_clean),
            lrclib_search(client, settings, q, limit_clean)
        ),
    };

    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut merged: Vec<Value> = Vec::new();

    for item in itunes_list {
        let key = (
            item.get("artist")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_lowercase(),
            item.get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_lowercase(),
        );
        if seen.insert(key) {
            merged.push(item);
        }
    }
    for item in lrclib_list {
        let key = (
            item.get("artist")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_lowercase(),
            item.get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_lowercase(),
        );
        if seen.contains(&key) {
            let existing = merged
                .iter_mut()
                .find(|m| {
                    (
                        m.get("artist")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_lowercase(),
                        m.get("title")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_lowercase(),
                    ) == key
                })
                .expect("seen key in merged");
            let obj = existing.as_object_mut().expect("search item object");
            if obj
                .get("lyric_snippet")
                .map(|v| v.is_null())
                .unwrap_or(true)
            {
                obj.insert("lyric_snippet".to_string(), item["lyric_snippet"].clone());
            }
            if obj.get("lyrics").is_none() {
                obj.insert("lyrics".to_string(), item["lyrics"].clone());
                obj.insert("lyrics_source".to_string(), item["lyrics_source"].clone());
            }
            continue;
        }
        seen.insert(key);
        merged.push(item);
    }

    merged.truncate(limit_clean);
    json!({
        "query": q,
        "mode": mode_clean,
        "results": merged,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::Query;
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use std::collections::HashMap;

    fn mock_settings(base: &str) -> Settings {
        Settings {
            database_url: String::new(),
            openai_api_key: "sk-test".into(),
            openai_vision_model: "gpt-4.1".into(),
            openai_vision_fallback_model: "gpt-4o".into(),
            openai_base_url: base.into(),
            shazam_base_url: base.into(),
            itunes_base_url: base.into(),
            lrclib_base_url: base.into(),
            ffmpeg_bin: "ffmpeg".into(),
            ffmpeg_timeout_secs: 15,
            zaebingo_pin: "123456".into(),
            public_base_url: "https://example.com".into(),
            brand_name: "ЗаеБинго".into(),
            max_upload_bytes: 12 * 1024 * 1024,
            bind_addr: "127.0.0.1:0".into(),
            static_dir: "static".into(),
        }
    }

    async fn spawn_mock_upstreams() -> (
        String,
        tokio::sync::oneshot::Sender<()>,
        tokio::task::JoinHandle<()>,
    ) {
        let app = Router::new()
            .route(
                "/discovery/v5/en-US/US/iphone/-/tag/{u1}/{u2}",
                post(|axum::extract::Path((u1, _u2)): axum::extract::Path<(String, String)>, Json(body): Json<Value>| async move {
                    let _ = u1;
                    let ms = body.pointer("/signature/samplems").and_then(|v| v.as_u64()).unwrap_or(0);
                    // Use sample_ms parity or special headers? We pass different audio durations:
                    // 1000ms -> matched ABBA (no lyrics -> enriched), 2000ms -> matched=false, 3000ms -> empty title
                    match ms {
                        900..=1100 => (
                            StatusCode::OK,
                            Json(json!({
                                "track": {
                                    "key": "555",
                                    "title": "Dancing Queen",
                                    "subtitle": "ABBA",
                                    "images": { "coverarthq": "https://img/hq.jpg" },
                                    "genres": { "primary": "Pop" },
                                    "hub": { "actions": [{ "type": "uri", "uri": "https://audio-ssl.itunes.apple.com/p.m4a" }] },
                                    "sections": [{ "type": "SONG", "metadata": [{ "title": "Album", "text": "Arrival" }] }]
                                }
                            })),
                        )
                            .into_response(),
                        1900..=2100 => (StatusCode::OK, Json(json!({}))).into_response(),
                        2900..=3100 => (
                            StatusCode::OK,
                            Json(json!({ "track": { "key": "1", "title": "  ", "subtitle": "A" } })),
                        )
                            .into_response(),
                        3900..=4100 => (StatusCode::BAD_GATEWAY, Json(json!({}))).into_response(),
                        _ => (StatusCode::OK, "not json").into_response(),
                    }
                }),
            )
            .route(
                "/discovery/v5/en-US/US/iphone/-/track/{id}",
                get(|axum::extract::Path(id): axum::extract::Path<String>| async move {
                    let _ = id == "badjson";
                    match id.as_str() {
                        "404" => (StatusCode::NOT_FOUND, Json(json!({}))).into_response(),
                        "998" => (StatusCode::OK, "oops").into_response(),
                        "997" => (StatusCode::OK, Json(json!({ "title": "" }))).into_response(),
                        _ => (
                            StatusCode::OK,
                            Json(json!({
                                "key": id,
                                "title": "Waterloo",
                                "subtitle": "ABBA",
                                "sections": [{ "type": "LYRICS", "text": ["My my", "At Waterloo"], "footer": "credits" }]
                            })),
                        )
                            .into_response(),
                    }
                }),
            )
            .route(
                "/search",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    let country = q.get("country").map(String::as_str).unwrap_or("");
                    let term = q.get("term").map(String::as_str).unwrap_or("");
                    if term == "err_http" {
                        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({}))).into_response();
                    }
                    if term == "bad_json" {
                        return (StatusCode::OK, "bad").into_response();
                    }
                    if country == "EE" && term == "fallback" {
                        return (StatusCode::OK, Json(json!({ "results": [] }))).into_response();
                    }
                    if term == "none_found" {
                        return (StatusCode::OK, Json(json!({ "results": [] }))).into_response();
                    }
                    if term == "not_array" {
                        return (StatusCode::OK, Json(json!({ "results": "bad" }))).into_response();
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "results": [
                                {
                                    "trackId": 101,
                                    "artistName": "ABBA",
                                    "trackName": "Dancing Queen",
                                    "artworkUrl100": "https://img/100x100bb.jpg",
                                    "collectionName": "Arrival",
                                    "releaseDate": "1976-08-15T00:00:00Z",
                                    "primaryGenreName": "Pop",
                                    "previewUrl": "https://audio-ssl.itunes.apple.com/dq.m4a",
                                    "trackViewUrl": "https://music.apple.com/song/101"
                                },
                                {
                                    "trackId": 102,
                                    "artistName": "ABBA",
                                    "trackName": "Dancing Queen",
                                    "releaseDate": "abcd",
                                    "artworkUrl100": "https://img/100x100bb.jpg"
                                },
                                {
                                    "trackId": 103,
                                    "artistName": "ABBA",
                                    "trackName": "Dancing Queen",
                                    "releaseDate": "20",
                                    "artworkUrl100": "https://img/100x100bb.jpg"
                                }
                            ]
                        })),
                    )
                        .into_response()
                }),
            )
            .route(
                "/api/get",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    let tn = q.get("track_name").map(String::as_str).unwrap_or("");
                    if tn == "Dancing Queen" {
                        return (
                            StatusCode::OK,
                            Json(json!({
                                "artistName": "ABBA",
                                "trackName": "Dancing Queen",
                                "albumName": "Arrival",
                                "plainLyrics": "You can dance\nYou can jive\nHaving the time of your life",
                                "syncedLyrics": "[00:01.00] You can dance"
                            })),
                        )
                            .into_response();
                    }
                    if tn == "EmptyLyrics" {
                        return (StatusCode::OK, Json(json!({ "plainLyrics": "" }))).into_response();
                    }
                    if tn == "SyncedOnly" {
                        return (
                            StatusCode::OK,
                            Json(json!({ "plainLyrics": "", "syncedLyrics": "[00:01.00] Hi" })),
                        )
                            .into_response();
                    }
                    if tn == "BadJsonLyrics" {
                        return (StatusCode::OK, "not json").into_response();
                    }
                    (StatusCode::NOT_FOUND, Json(json!({}))).into_response()
                }),
            )
            .route(
                "/{country}/rss/topsongs/limit={limit}/json",
                get(|axum::extract::Path((country, limit)): axum::extract::Path<(String, String)>| async move {
                    if country == "gb" {
                        return (StatusCode::BAD_GATEWAY, Json(json!({}))).into_response();
                    }
                    if country == "de" {
                        return (StatusCode::OK, "not json").into_response();
                    }
                    if country == "fi" {
                        return (
                            StatusCode::OK,
                            Json(json!({
                                "feed": {
                                    "entry": {
                                        "im:name": { "label": "Single Hit" },
                                        "im:artist": { "label": "Solo Artist" },
                                        "im:releaseDate": { "label": "abcd" },
                                        "im:image": [{ "label": "https://img/170x170bb.png" }],
                                        "link": [
                                            { "attributes": { "rel": "alternate", "href": "https://music.apple.com/s/1" } },
                                            { "attributes": { "rel": "enclosure", "href": "https://audio-ssl.itunes.apple.com/s.m4a" } }
                                        ]
                                    }
                                }
                            })),
                        )
                            .into_response();
                    }
                    if country == "lv" {
                        return (StatusCode::OK, Json(json!({ "feed": {} }))).into_response();
                    }
                    if country == "lt" {
                        return (
                            StatusCode::OK,
                            Json(json!({ "feed": { "entry": "not-an-object" } })),
                        )
                            .into_response();
                    }
                    let _ = limit;
                    (
                        StatusCode::OK,
                        Json(json!({
                            "feed": {
                                "entry": [
                                    {
                                        "im:name": { "label": "Dancing Queen" },
                                        "im:artist": { "label": "ABBA" },
                                        "im:image": [{ "label": "https://img/170x170bb.jpg" }],
                                        "im:collection": { "im:name": { "label": "Arrival" } },
                                        "im:releaseDate": { "label": "1976-08-15T00:00:00Z" },
                                        "category": { "attributes": { "label": "Pop" } },
                                        "link": [
                                            { "attributes": { "rel": "other", "href": "https://x" } },
                                            { "attributes": { "rel": "alternate", "href": "https://music.apple.com/dq" } },
                                            { "attributes": { "rel": "alternate", "href": "https://music.apple.com/dq2" } },
                                            { "attributes": { "rel": "enclosure", "href": "https://audio-ssl.itunes.apple.com/dq.m4a" } },
                                            { "attributes": { "rel": "enclosure", "href": "https://audio-ssl.itunes.apple.com/dq2.m4a" } }
                                        ]
                                    },
                                    { "im:artist": { "label": "NoName" } },
                                    {
                                        "im:name": { "label": "Short Year Hit" },
                                        "im:artist": { "label": "Artist 2" },
                                        "im:releaseDate": { "label": "20" }
                                    }
                                ]
                            }
                        })),
                    )
                        .into_response()
                }),
            )
            .route(
                "/api/search",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    let q_val = q.get("q").map(String::as_str).unwrap_or("");
                    if q_val == "err_http" {
                        (StatusCode::BAD_GATEWAY, Json(json!([]))).into_response()
                    } else if q_val == "bad_json" {
                        (StatusCode::OK, "not json").into_response()
                    } else if q_val.contains("missing_song") {
                        (StatusCode::OK, Json(json!([]))).into_response()
                    } else if q_val == "synced_search" {
                        (
                            StatusCode::OK,
                            Json(json!([{
                                "artistName": "A",
                                "trackName": "S",
                                "plainLyrics": "",
                                "syncedLyrics": "[00:01.00] Hi"
                            }])),
                        )
                            .into_response()
                    } else {
                        (
                            StatusCode::OK,
                            Json(json!([
                                { "artistName": "NoTitle", "trackName": "" },
                                { "artistName": "X", "trackName": "NoLyrics", "plainLyrics": "" },
                                {
                                    "artistName": "ABBA",
                                    "trackName": "Dancing Queen",
                                    "albumName": "Arrival",
                                    "plainLyrics": "You can dance\nYou can jive\nHaving the time of your life",
                                    "syncedLyrics": "[00:01.00] You can dance"
                                },
                                {
                                    "artistName": "ABBA",
                                    "trackName": "Dancing Queen",
                                    "albumName": "Arrival",
                                    "plainLyrics": "You can dance\nDuplicate track"
                                },
                                {
                                    "artistName": "Queen",
                                    "trackName": "Radio Ga Ga",
                                    "albumName": "The Works",
                                    "plainLyrics": ""
                                }
                            ])),
                        )
                            .into_response()
                    }
                }),
            );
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

    async fn make_sine_wav_dur(dur_s: &str) -> Vec<u8> {
        let dur = format!("sine=frequency=440:duration={}", dur_s);
        let out = Command::new("ffmpeg")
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
                &dur,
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
            .unwrap();
        assert!(out.status.success());
        out.stdout
    }

    #[test]
    fn test_helpers_encode_links_artwork_suffix_snippet() {
        assert_eq!(percent_encode("ABBA & Co"), "ABBA+%26+Co");
        assert_eq!(
            upscale_artwork(Some("https://x/100x100bb.jpg")).as_deref(),
            Some("https://x/600x600bb.jpg")
        );
        assert_eq!(upscale_artwork(None), None);
        for (f, ext) in [
            (Some("a.webm"), ".webm"),
            (Some("a.mp4"), ".mp4"),
            (Some("a.m4a"), ".m4a"),
            (Some("a.ogg"), ".ogg"),
            (Some("a.wav"), ".wav"),
            (Some("a.mp3"), ".mp3"),
            (Some("a.aac"), ".aac"),
            (Some("a.flac"), ".flac"),
            (Some("a.opus"), ".opus"),
            (Some("a.unknown"), ".webm"),
            (None, ".webm"),
        ] {
            assert_eq!(guess_suffix(f), ext);
        }

        let lyrics = "First line\nYou can dance tonight\nLast line";
        assert_eq!(
            extract_lyric_snippet(lyrics, "can dance").as_deref(),
            Some("You can dance tonight")
        );
        assert_eq!(
            extract_lyric_snippet(lyrics, "tonight foo").as_deref(),
            Some("You can dance tonight")
        );
        assert_eq!(
            extract_lyric_snippet(lyrics, "zzz").as_deref(),
            Some("First line")
        );
        assert_eq!(
            extract_lyric_snippet(lyrics, "   ").as_deref(),
            Some("First line")
        );
        assert_eq!(
            extract_lyric_snippet(lyrics, "a b").as_deref(),
            Some("First line")
        );
        assert_eq!(extract_lyric_snippet("", "abc"), None);

        let links = build_external_links("ABBA", "DQ", None, None);
        assert!(links["spotify"].as_str().unwrap().contains("spotify.com"));
        assert!(links["youtube"].as_str().unwrap().contains("youtube.com"));
    }

    #[test]
    fn test_extract_track_payload() {
        let sample = json!({
            "key": "123456",
            "title": "Blinding Lights",
            "subtitle": "The Weeknd",
            "isrc": "USUG11904206",
            "url": "https://www.shazam.com/track/123456",
            "images": { "coverarthq": "https://example.com/hq.jpg" },
            "genres": { "primary": "Pop" },
            "hub": {
                "actions": [{ "type": "uri", "uri": "https://audio-ssl.itunes.apple.com/p.m4a" }],
                "options": [{ "actions": [{ "uri": "https://music.apple.com/song/123" }] }]
            },
            "sections": [
                {
                    "type": "SONG",
                    "metadata": [
                        { "title": "Album", "text": "After Hours" },
                        { "title": "Released", "text": "2019" },
                        { "title": "Label", "text": "XO" },
                        { "title": "Empty", "text": "   " },
                        { "title": "Other", "text": "Ignored" }
                    ]
                },
                {
                    "type": "LYRICS",
                    "text": ["Yeah", "I've been tryna call"],
                    "footer": "Writer(s): ..."
                }
            ]
        });
        let p = extract_track_payload(&sample);
        assert_eq!(p["track_id"], "123456");
        assert_eq!(p["isrc"], "USUG11904206");
        assert_eq!(p["album"], "After Hours");
        assert_eq!(p["year"], "2019");
        assert_eq!(p["label"], "XO");
        assert_eq!(p["genre"], "Pop");
        assert_eq!(p["preview_url"], "https://audio-ssl.itunes.apple.com/p.m4a");
        assert_eq!(p["lyrics_source"], "shazam");
        assert_eq!(p["lyrics"].as_array().unwrap().len(), 2);

        // Alternative payload paths: background image, .m4a without type=uri, apple option after non-apple, empty SONG/LYRICS
        let alt = json!({
            "key": "",
            "title": "Alt",
            "subtitle": "Sub",
            "images": { "background": "https://example.com/bg.jpg" },
            "hub": {
                "actions": [
                    {},
                    { "type": "other", "uri": "https://example.com/other" },
                    { "type": "apple", "uri": "https://audio-ssl.itunes.apple.com/x.m4a" },
                    { "type": "uri", "uri": "https://example.com/second.m4a" }
                ],
                "options": [
                    { "actions": [{}, { "uri": "https://spotify.com/x" }, { "uri": "https://music.apple.com/a/1" }, { "uri": "https://music.apple.com/a/2" }] }
                ]
            },
            "sections": [
                { "type": "SONG" },
                { "type": "LYRICS", "text": ["line1"] },
                { "type": "LYRICS" },
                { "type": "OTHER" }
            ]
        });
        let p2 = extract_track_payload(&alt);
        assert_eq!(p2["cover_url"], "https://example.com/bg.jpg");
        assert_eq!(
            p2["preview_url"],
            "https://audio-ssl.itunes.apple.com/x.m4a"
        );
        assert_eq!(p2["apple_music_url"], "https://music.apple.com/a/1");

        // Minimal track with empty hub and missing actions/options
        let empty_hub = extract_track_payload(
            &json!({ "title": "EH", "subtitle": "A", "hub": { "options": [{}] } }),
        );
        assert_eq!(empty_hub["title"], "EH");

        // Also minimal track with no hub / no sections
        let min_p = extract_track_payload(&json!({ "title": "Min", "subtitle": "Art" }));
        assert_eq!(min_p["title"], "Min");
        assert!(min_p["lyrics"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_shazam_service_mock_flows_and_errors() {
        let (base, up_tx, up_h) = spawn_mock_upstreams().await;
        let mut settings = mock_settings(&base);
        let client = reqwest::Client::new();

        // Recognize: too short, too quiet/short valid wav (<4096 bytes PCM), invalid bytes
        assert!(recognize_audio(&client, &settings, b"tiny", Some("a.wav"))
            .await
            .is_err());
        let short_wav = make_sine_wav_dur("0.05").await;
        assert!(
            recognize_audio(&client, &settings, &short_wav, Some("short.wav"))
                .await
                .is_err()
        );
        assert!(
            recognize_audio(&client, &settings, &[0u8; 1024], Some("bad.wav"))
                .await
                .is_err()
        );

        // 1s -> matched ABBA + lrclib enrichment
        let wav1 = make_sine_wav_dur("1").await;
        let rec = recognize_audio(&client, &settings, &wav1, Some("s.wav"))
            .await
            .unwrap();
        assert_eq!(rec["matched"], true);
        assert_eq!(rec["track"]["lyrics_source"], "lrclib");

        // 2s -> matched=false (no track); 3s -> matched=false (empty title)
        let wav2 = make_sine_wav_dur("2").await;
        assert_eq!(
            recognize_audio(&client, &settings, &wav2, Some("s.wav"))
                .await
                .unwrap()["matched"],
            false
        );
        let wav3 = make_sine_wav_dur("3").await;
        assert_eq!(
            recognize_audio(&client, &settings, &wav3, Some("s.wav"))
                .await
                .unwrap()["matched"],
            false
        );

        // 4s -> HTTP 502 error; 5s -> invalid JSON error
        let wav4 = make_sine_wav_dur("4").await;
        assert!(recognize_audio(&client, &settings, &wav4, Some("s.wav"))
            .await
            .is_err());
        let wav5 = make_sine_wav_dur("5").await;
        assert!(recognize_audio(&client, &settings, &wav5, Some("s.wav"))
            .await
            .is_err());

        // missing ffmpeg binary & timeout
        let mut bad_ffmpeg = settings.clone();
        bad_ffmpeg.ffmpeg_bin = "definitely_missing_ffmpeg_binary_xyz".into();
        assert!(decode_to_pcm_16k_mono(&bad_ffmpeg, &wav1, Some("s.wav"))
            .await
            .is_err());

        let mut fail_empty_err = settings.clone();
        fail_empty_err.ffmpeg_bin = "false".into();
        assert!(
            decode_to_pcm_16k_mono(&fail_empty_err, &wav1, Some("s.wav"))
                .await
                .is_err()
        );

        let slow_script = std::env::temp_dir().join(format!("zb_slow_{}.sh", Uuid::new_v4()));
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(&slow_script, "#!/bin/sh\nsleep 2\n").unwrap();
            std::fs::set_permissions(&slow_script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut slow_ffmpeg = settings.clone();
        slow_ffmpeg.ffmpeg_bin = slow_script.to_str().unwrap().to_string();
        slow_ffmpeg.ffmpeg_timeout_secs = 1;
        let timeout_res = decode_to_pcm_16k_mono(&slow_ffmpeg, &wav1, Some("s.wav")).await;
        let _ = std::fs::remove_file(&slow_script);
        assert!(timeout_res.is_err());

        // track_about branches
        assert!(get_track_details(&client, &settings, "   ").await.is_err());
        assert!(get_track_details(&client, &settings, "abc").await.is_err());
        assert!(get_track_details(&client, &settings, "404").await.is_err());
        assert!(get_track_details(&client, &settings, "998").await.is_err());
        assert!(get_track_details(&client, &settings, "997").await.is_err());
        let td = get_track_details(&client, &settings, "777").await.unwrap();
        assert_eq!(td["title"], "Waterloo");
        assert_eq!(td["lyrics_source"], "shazam");

        // lyrics branches (including /api/search HTTP error & invalid JSON)
        assert_eq!(
            fetch_lyrics(&client, &settings, "", "", 3).await["found"],
            false
        );
        assert_eq!(
            fetch_lyrics(&client, &settings, "ABBA", "Dancing Queen", 3).await["found"],
            true
        );
        assert_eq!(
            fetch_lyrics(&client, &settings, "ABBA", "EmptyLyrics", 3).await["found"],
            true
        );
        assert_eq!(
            fetch_lyrics(&client, &settings, "ABBA", "SyncedOnly", 3).await["found"],
            true
        );
        assert_eq!(
            fetch_lyrics(&client, &settings, "ABBA", "", 3).await["found"],
            true
        );
        assert_eq!(
            fetch_lyrics(&client, &settings, "", "synced_search", 3).await["found"],
            true
        );
        assert_eq!(
            fetch_lyrics(&client, &settings, "ABBA", "BadJsonLyrics", 3).await["found"],
            true
        );
        assert_eq!(
            fetch_lyrics(&client, &settings, "X", "missing_song", 3).await["found"],
            false
        );
        assert_eq!(
            fetch_lyrics(&client, &settings, "", "err_http", 3).await["found"],
            false
        );
        assert_eq!(
            fetch_lyrics(&client, &settings, "", "bad_json", 3).await["found"],
            false
        );

        // enrich_lyrics_if_missing edge cases
        let mut no_title = json!({ "title": "", "lyrics": [] });
        enrich_lyrics_if_missing(&client, &settings, &mut no_title, 2).await;
        let mut not_found = json!({ "artist": "X", "title": "missing_song", "lyrics": [] });
        enrich_lyrics_if_missing(&client, &settings, &mut not_found, 2).await;

        // search_tracks branches
        assert!(
            search_tracks(&client, &settings, "", "all", 5).await["results"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        let all = search_tracks(&client, &settings, "dance", "other_mode", 10).await;
        assert_eq!(all["mode"], "all");
        assert_eq!(all["results"].as_array().unwrap().len(), 3);
        assert!(!all["results"][0]["lyric_snippet"].is_null());
        assert_eq!(
            search_tracks(&client, &settings, "fallback", "track", 5).await["results"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(
            search_tracks(&client, &settings, "none_found", "track", 5).await["results"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert!(
            search_tracks(&client, &settings, "not_array", "track", 5).await["results"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            search_tracks(&client, &settings, "radio", "lyrics", 5).await["results"][0]
                ["matched_by"],
            "lyrics"
        );
        assert!(
            search_tracks(&client, &settings, "err_http", "all", 5).await["results"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert!(
            search_tracks(&client, &settings, "bad_json", "all", 5).await["results"]
                .as_array()
                .unwrap()
                .is_empty()
        );

        // Network errors (closed local port)
        settings.shazam_base_url = "http://127.0.0.1:9".into();
        settings.itunes_base_url = "http://127.0.0.1:9".into();
        settings.lrclib_base_url = "http://127.0.0.1:9".into();
        assert!(recognize_audio(&client, &settings, &wav1, Some("s.wav"))
            .await
            .is_err());
        assert!(get_track_details(&client, &settings, "777").await.is_err());
        assert_eq!(
            fetch_lyrics(&client, &settings, "A", "B", 2).await["found"],
            false
        );
        assert!(itunes_search(&client, &settings, "q", 5).await.is_empty());
        assert!(lrclib_search(&client, &settings, "q", 5).await.is_empty());
        assert!(get_top_charts(&client, &settings, "ee", 5).await["results"]
            .as_array()
            .unwrap()
            .is_empty());

        let _ = up_tx.send(());
        let _ = up_h.await;
    }

    #[tokio::test]
    async fn test_get_top_charts_all_branches() {
        let (base, up_tx, up_h) = spawn_mock_upstreams().await;
        let settings = mock_settings(&base);
        let client = reqwest::Client::new();

        // Unknown country falls back to ee (array entry, skips item without im:name)
        let ee = get_top_charts(&client, &settings, "zz", 5).await;
        assert_eq!(ee["country"], "ee");
        assert_eq!(ee["results"].as_array().unwrap().len(), 2);
        assert_eq!(ee["results"][0]["cover_url"], "https://img/600x600bb.jpg");

        // Single object entry ("fi")
        let fi = get_top_charts(&client, &settings, "fi", 5).await;
        assert_eq!(fi["results"].as_array().unwrap().len(), 1);
        assert_eq!(fi["results"][0]["cover_url"], "https://img/600x600bb.png");

        // HTTP error ("gb"), bad JSON ("de"), missing entry ("lv")
        assert!(get_top_charts(&client, &settings, "gb", 5).await["results"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(get_top_charts(&client, &settings, "de", 5).await["results"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(get_top_charts(&client, &settings, "lv", 5).await["results"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(get_top_charts(&client, &settings, "lt", 5).await["results"]
            .as_array()
            .unwrap()
            .is_empty());

        let _ = up_tx.send(());
        let _ = up_h.await;
    }
}
