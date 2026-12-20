use std::collections::HashMap;

use postgres::{Client, NoTls};
use serde_json::{json, Value};

const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS public.app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.zaebingo_decks (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('browser', 'mcp', 'preset')),
  cards JSONB NOT NULL CHECK (jsonb_array_length(cards) BETWEEN 1 AND 16),
  prize_marks JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_array_length(prize_marks) <= 13),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.zaebingo_recognitions (
  deck_id TEXT NOT NULL REFERENCES public.zaebingo_decks (id) ON DELETE CASCADE,
  event_id UUID NOT NULL,
  seq BIGINT GENERATED ALWAYS AS IDENTITY,
  recognized_at TIMESTAMPTZ NOT NULL,
  artist TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('Shazam', 'OpenAI')),
  cells JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_array_length(cells) <= 16),
  PRIMARY KEY (deck_id, event_id)
);

CREATE INDEX IF NOT EXISTS zaebingo_recognitions_order
  ON public.zaebingo_recognitions (deck_id, recognized_at, seq);
";

fn run_pg<T, F>(database_url: &str, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&mut Client) -> Result<T, String> + Send + 'static,
{
    if database_url.trim().is_empty() {
        return Err("PostgreSQL DATABASE_URL не настроен.".to_string());
    }
    let url = database_url.to_string();
    std::thread::spawn(move || {
        let mut client =
            Client::connect(&url, NoTls).map_err(|e| format!("PostgreSQL connect error: {e}"))?;
        f(&mut client)
    })
    .join()
    .expect("postgres worker thread")
}

pub fn init_schema(database_url: &str) -> Result<(), String> {
    run_pg(database_url, |client| {
        client
            .batch_execute(SCHEMA_SQL)
            .map_err(|e| format!("PostgreSQL schema error: {e}"))
    })
}

pub fn load_settings(database_url: &str) -> HashMap<String, String> {
    let Ok(rows) = run_pg(database_url, |client| {
        client
            .query("SELECT key, value FROM public.app_settings", &[])
            .map_err(|e| format!("PostgreSQL query error: {e}"))
    }) else {
        return HashMap::new();
    };

    let mut map = HashMap::new();
    for row in rows {
        let key: String = row.get(0);
        let value: String = row.get(1);
        map.insert(key.trim().to_string(), value.trim().to_string());
    }
    map
}

pub fn save_setting(database_url: &str, key: &str, value: &str) -> Result<(), String> {
    let k = key.trim().to_string();
    if k.is_empty() {
        return Err("Ключ настройки пуст.".to_string());
    }
    let v = value.to_string();
    run_pg(database_url, move |client| {
        client
            .execute(
                "INSERT INTO public.app_settings (key, value, updated_at) VALUES ($1, $2, now()) \
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
                &[&k, &v],
            )
            .map_err(|e| format!("PostgreSQL setting error: {e}"))?;
        Ok(())
    })
}

pub fn get_deck(database_url: &str, id: &str) -> Result<Option<Value>, String> {
    let deck_id = id.trim().to_string();
    if deck_id.is_empty() {
        return Err("Идентификатор колоды обязателен.".to_string());
    }
    run_pg(database_url, move |client| {
        let opt = client
            .query_opt(
                "SELECT id, source, cards, prize_marks FROM public.zaebingo_decks WHERE id = $1",
                &[&deck_id],
            )
            .map_err(|e| format!("PostgreSQL get_deck error: {e}"))?;
        Ok(opt.map(|row| {
            let id_col: String = row.get(0);
            let source_col: String = row.get(1);
            let cards_col: Value = row.get(2);
            let marks_col: Value = row.get(3);
            json!({
                "id": id_col,
                "source": source_col,
                "cards": cards_col,
                "prize_marks": marks_col,
            })
        }))
    })
}

pub fn upsert_deck(
    database_url: &str,
    id: &str,
    source: &str,
    cards: &Value,
    prize_marks: &Value,
) -> Result<(), String> {
    let deck_id = id.trim().to_string();
    if deck_id.is_empty() {
        return Err("Идентификатор колоды обязателен.".to_string());
    }
    let src = source.trim().to_string();
    let cards_val = cards.clone();
    let marks_val = prize_marks.clone();
    run_pg(database_url, move |client| {
        client
            .execute(
                "INSERT INTO public.zaebingo_decks (id, source, cards, prize_marks, updated_at) \
                 VALUES ($1, $2, $3, $4, now()) \
                 ON CONFLICT (id) DO UPDATE SET \
                   source = EXCLUDED.source, \
                   cards = EXCLUDED.cards, \
                   prize_marks = EXCLUDED.prize_marks, \
                   updated_at = now()",
                &[&deck_id, &src, &cards_val, &marks_val],
            )
            .map_err(|e| format!("PostgreSQL upsert_deck error: {e}"))?;
        Ok(())
    })
}

pub fn list_recognitions(database_url: &str, deck_id: &str) -> Result<Vec<Value>, String> {
    let did = deck_id.trim().to_string();
    if did.is_empty() {
        return Err("Идентификатор колоды обязателен.".to_string());
    }
    run_pg(database_url, move |client| {
        let rows = client
            .query(
                "SELECT event_id::text, \
                        to_char(recognized_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), \
                        artist, title, source, cells \
                 FROM public.zaebingo_recognitions \
                 WHERE deck_id = $1 \
                 ORDER BY recognized_at DESC, seq DESC \
                 LIMIT 250",
                &[&did],
            )
            .map_err(|e| format!("PostgreSQL list_recognitions error: {e}"))?;
        Ok(rows
            .into_iter()
            .map(|r| {
                let id_col: String = r.get(0);
                let at_col: String = r.get(1);
                let artist_col: String = r.get(2);
                let title_col: String = r.get(3);
                let source_col: String = r.get(4);
                let cells_col: Value = r.get(5);
                json!({
                    "id": id_col,
                    "at": at_col,
                    "artist": artist_col,
                    "title": title_col,
                    "source": source_col,
                    "cells": cells_col,
                })
            })
            .collect())
    })
}

pub fn append_recognition(database_url: &str, deck_id: &str, entry: &Value) -> Result<(), String> {
    let did = deck_id.trim().to_string();
    if did.is_empty() {
        return Err("Идентификатор колоды обязателен.".to_string());
    }
    let event_uuid = match entry
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(id) => id.to_string(),
        None => uuid::Uuid::new_v4().to_string(),
    };
    let artist = entry
        .get("artist")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(512)
        .collect::<String>();
    let title = entry
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(512)
        .collect::<String>();
    if title.is_empty() {
        return Err("Название песни обязательно.".to_string());
    }
    let source = entry
        .get("source")
        .and_then(|v| v.as_str())
        .unwrap_or("Shazam")
        .trim()
        .to_string();
    let cells = entry.get("cells").cloned().unwrap_or_else(|| json!([]));

    run_pg(database_url, move |client| {
        client
            .execute(
                "INSERT INTO public.zaebingo_recognitions \
                 (deck_id, event_id, recognized_at, artist, title, source, cells) \
                 VALUES ($1, $2::text::uuid, now(), $3, $4, $5, $6) \
                 ON CONFLICT (deck_id, event_id) DO NOTHING",
                &[&did, &event_uuid, &artist, &title, &source, &cells],
            )
            .map_err(|e| format!("PostgreSQL append_recognition error: {e}"))?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_pg_url() -> String {
        std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set for db tests")
    }

    #[test]
    fn test_postgres_settings_decks_and_recognitions_roundtrip() {
        // Error branches when URL is empty or unreachable
        assert!(init_schema("").is_err());
        assert!(init_schema("postgres://bad:bad@127.0.0.1:9/none").is_err());
        assert!(load_settings("").is_empty());
        assert!(load_settings("postgres://bad:bad@127.0.0.1:9/none").is_empty());
        assert!(save_setting(&test_pg_url(), "  ", "v").is_err());
        assert!(get_deck(&test_pg_url(), "").is_err());
        assert!(upsert_deck(&test_pg_url(), "", "browser", &json!([{}]), &json!([])).is_err());
        assert!(list_recognitions(&test_pg_url(), "").is_err());
        assert!(append_recognition(&test_pg_url(), "", &json!({})).is_err());

        let url = test_pg_url();
        init_schema(&url).unwrap();

        // Test query error inside load_settings via temporary dropped/renamed schema check on isolated run
        run_pg(&url, |c| {
            c.batch_execute(
                "DELETE FROM public.app_settings WHERE key LIKE 'test_%'; \
                 DELETE FROM public.zaebingo_decks WHERE id LIKE 'test:%';",
            )
            .expect("cleanup sql");
            Ok(())
        })
        .unwrap();

        // Settings save + upsert + load
        save_setting(&url, "test_pin", "111111").unwrap();
        save_setting(&url, "test_pin", "424242").unwrap();
        let loaded = load_settings(&url);
        assert_eq!(loaded.get("test_pin").map(String::as_str), Some("424242"));

        // Invalid deck constraint returns DB error cleanly
        assert!(upsert_deck(&url, "test:bad", "invalid_src", &json!([{}]), &json!([])).is_err());

        // Missing deck -> Ok(None), upsert -> Ok(Some)
        assert_eq!(get_deck(&url, "test:deck1").unwrap(), None);
        let cards = json!([{ "name": "Личная", "rows": 4, "cols": 9, "songs": [], "marks": [] }]);
        upsert_deck(&url, "test:deck1", "browser", &cards, &json!([false, true])).unwrap();
        let fetched = get_deck(&url, "test:deck1").unwrap().unwrap();
        assert_eq!(fetched["source"], "browser");
        assert_eq!(fetched["prize_marks"], json!([false, true]));

        // Recognitions append validation + roundtrip
        assert!(append_recognition(&url, "test:deck1", &json!({ "title": "" })).is_err());
        assert!(append_recognition(
            &url,
            "test:deck1",
            &json!({ "id": "not-a-uuid", "artist": "ABBA", "title": "SOS", "source": "Shazam" })
        )
        .is_err());

        let ev_id = uuid::Uuid::new_v4().to_string();
        append_recognition(
            &url,
            "test:deck1",
            &json!({
                "id": ev_id,
                "artist": "ABBA",
                "title": "Dancing Queen",
                "source": "Shazam",
                "cells": ["Личная A1"]
            }),
        )
        .unwrap();
        let recs = list_recognitions(&url, "test:deck1").unwrap();
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0]["title"], "Dancing Queen");

        // Empty/missing event id auto-generates UUID
        append_recognition(
            &url,
            "test:deck1",
            &json!({ "artist": "ABBA", "title": "Waterloo" }),
        )
        .unwrap();
        assert_eq!(list_recognitions(&url, "test:deck1").unwrap().len(), 2);

        // Trigger query errors cleanly against /postgres database (lacks app_settings & zaebingo_* tables)
        let missing_tables_url = url.replacen("/zaebingo_test", "/postgres", 1);
        assert!(load_settings(&missing_tables_url).is_empty());
        assert!(get_deck(&missing_tables_url, "test:deck1").is_err());
        assert!(list_recognitions(&missing_tables_url, "test:deck1").is_err());

        // Trigger write error cleanly via read-only transaction option
        let ro_url = format!("{url}?options=-cdefault_transaction_read_only%3Don");
        assert!(init_schema(&ro_url).is_err());
        assert!(save_setting(&ro_url, "test_ro", "v").is_err());

        run_pg(&url, |c| {
            c.batch_execute(
                "DELETE FROM public.app_settings WHERE key LIKE 'test_%'; \
                 DELETE FROM public.zaebingo_decks WHERE id LIKE 'test:%';",
            )
            .expect("cleanup sql");
            Ok(())
        })
        .unwrap();
    }
}
