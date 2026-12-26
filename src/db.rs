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
pub(crate) mod mock_pg {
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;

    struct RecognitionRow {
        deck_id: String,
        event_id: String,
        artist: String,
        title: String,
        source: String,
        cells: Vec<u8>,
    }

    #[derive(Default)]
    struct DbState {
        settings: HashMap<String, String>,
        decks: HashMap<String, (String, Vec<u8>, Vec<u8>)>,
        recognitions: Vec<RecognitionRow>,
    }

    pub(crate) struct MockPgServer {
        addr: SocketAddr,
        stop: Arc<AtomicBool>,
        handle: Option<JoinHandle<()>>,
    }

    impl MockPgServer {
        pub(crate) fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock pg");
            let addr = listener.local_addr().expect("mock pg addr");
            let stop = Arc::new(AtomicBool::new(false));
            let stop_srv = Arc::clone(&stop);
            let state = Arc::new(Mutex::new(DbState::default()));

            let handle = std::thread::spawn(move || {
                let mut workers = Vec::new();
                while let Ok((stream, _)) = listener.accept() {
                    if stop_srv.load(Ordering::SeqCst) {
                        break;
                    }
                    let st = Arc::clone(&state);
                    workers.push(std::thread::spawn(move || handle_conn(stream, &st)));
                }
                for w in workers {
                    let _ = w.join();
                }
            });

            Self {
                addr,
                stop,
                handle: Some(handle),
            }
        }

        pub(crate) fn addr(&self) -> SocketAddr {
            self.addr
        }

        pub(crate) fn url(&self) -> String {
            format!("postgres://test:test@{}/zaebingo_test", self.addr)
        }
    }

    impl Drop for MockPgServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect(self.addr);
            let _ = self.handle.take().expect("mock pg server thread").join();
        }
    }

    fn read_cstr(buf: &[u8], off: &mut usize) -> String {
        let start = *off;
        let end = start
            + buf[start..]
                .iter()
                .position(|&b| b == 0)
                .expect("cstr null");
        *off = end + 1;
        String::from_utf8_lossy(&buf[start..end]).into_owned()
    }

    fn push_msg(out: &mut Vec<u8>, tag: u8, body: &[u8]) {
        out.push(tag);
        out.extend_from_slice(&((body.len() + 4) as i32).to_be_bytes());
        out.extend_from_slice(body);
    }

    fn send_error(out: &mut Vec<u8>, code: &str, msg: &str) {
        let mut body = Vec::new();
        for (k, v) in [(b'S', "ERROR"), (b'V', "ERROR"), (b'C', code), (b'M', msg)] {
            body.push(k);
            body.extend_from_slice(v.as_bytes());
            body.push(0);
        }
        body.push(0);
        push_msg(out, b'E', &body);
    }

    fn send_command_complete(out: &mut Vec<u8>, tag: &str) {
        let mut body = tag.as_bytes().to_vec();
        body.push(0);
        push_msg(out, b'C', &body);
    }

    fn send_ready(out: &mut Vec<u8>) {
        push_msg(out, b'Z', b"I");
    }

    fn describe_sql(sql: &str) -> (&'static [u32], &'static [(&'static str, u32)]) {
        if sql.starts_with("SELECT key, value FROM public.app_settings") {
            (&[], &[("key", 25), ("value", 25)])
        } else if sql.starts_with("INSERT INTO public.app_settings") {
            (&[25, 25], &[])
        } else if sql.starts_with("SELECT id, source, cards, prize_marks") {
            (
                &[25],
                &[
                    ("id", 25),
                    ("source", 25),
                    ("cards", 3802),
                    ("prize_marks", 3802),
                ],
            )
        } else if sql.starts_with("INSERT INTO public.zaebingo_decks") {
            (&[25, 25, 3802, 3802], &[])
        } else if sql.starts_with("SELECT event_id::text") {
            (
                &[25],
                &[
                    ("event_id", 25),
                    ("at", 25),
                    ("artist", 25),
                    ("title", 25),
                    ("source", 25),
                    ("cells", 3802),
                ],
            )
        } else if sql.starts_with("INSERT INTO public.zaebingo_recognitions") {
            (&[25, 25, 25, 25, 25, 3802], &[])
        } else {
            (&[25], &[])
        }
    }

    fn push_data_row(out: &mut Vec<u8>, cols: &[&[u8]]) {
        let mut body = Vec::new();
        body.extend_from_slice(&(cols.len() as i16).to_be_bytes());
        for col in cols {
            body.extend_from_slice(&(col.len() as i32).to_be_bytes());
            body.extend_from_slice(col);
        }
        push_msg(out, b'D', &body);
    }

    fn execute_sql(
        state: &Mutex<DbState>,
        missing_tables: bool,
        read_only: bool,
        sql: &str,
        params: &[Vec<u8>],
        out: &mut Vec<u8>,
    ) {
        if missing_tables {
            send_error(out, "42P01", "relation does not exist");
            return;
        }
        if read_only {
            send_error(out, "25006", "cannot execute in a read-only transaction");
            return;
        }

        let mut st = state.lock().expect("mock pg state lock");
        if sql.starts_with("SELECT key, value FROM public.app_settings") {
            let count = st.settings.len();
            for (k, v) in &st.settings {
                push_data_row(out, &[k.as_bytes(), v.as_bytes()]);
            }
            send_command_complete(out, &format!("SELECT {count}"));
        } else if sql.starts_with("INSERT INTO public.app_settings") {
            let k = String::from_utf8_lossy(&params[0]).into_owned();
            let v = String::from_utf8_lossy(&params[1]).into_owned();
            st.settings.insert(k, v);
            send_command_complete(out, "INSERT 0 1");
        } else if sql.starts_with("SELECT id, source, cards, prize_marks") {
            let did = String::from_utf8_lossy(&params[0]).into_owned();
            let mut count = 0;
            if let Some((src, cards, marks)) = st.decks.get(&did) {
                push_data_row(out, &[did.as_bytes(), src.as_bytes(), cards, marks]);
                count = 1;
            }
            send_command_complete(out, &format!("SELECT {count}"));
        } else if sql.starts_with("INSERT INTO public.zaebingo_decks") {
            let did = String::from_utf8_lossy(&params[0]).into_owned();
            let src = String::from_utf8_lossy(&params[1]).into_owned();
            if !matches!(src.as_str(), "browser" | "mcp" | "preset") {
                send_error(out, "23514", "violates check constraint");
                return;
            }
            st.decks
                .insert(did, (src, params[2].clone(), params[3].clone()));
            send_command_complete(out, "INSERT 0 1");
        } else if sql.starts_with("SELECT event_id::text") {
            let did = String::from_utf8_lossy(&params[0]).into_owned();
            let rows: Vec<_> = st
                .recognitions
                .iter()
                .rev()
                .filter(|r| r.deck_id == did)
                .take(250)
                .collect();
            for r in &rows {
                push_data_row(
                    out,
                    &[
                        r.event_id.as_bytes(),
                        b"2026-12-24T15:00:00Z",
                        r.artist.as_bytes(),
                        r.title.as_bytes(),
                        r.source.as_bytes(),
                        &r.cells,
                    ],
                );
            }
            send_command_complete(out, &format!("SELECT {}", rows.len()));
        } else if sql.starts_with("INSERT INTO public.zaebingo_recognitions") {
            let did = String::from_utf8_lossy(&params[0]).into_owned();
            let ev_id = String::from_utf8_lossy(&params[1]).into_owned();
            if uuid::Uuid::parse_str(&ev_id).is_err() {
                send_error(out, "22P02", "invalid input syntax for type uuid");
                return;
            }
            let artist = String::from_utf8_lossy(&params[2]).into_owned();
            let title = String::from_utf8_lossy(&params[3]).into_owned();
            let src = String::from_utf8_lossy(&params[4]).into_owned();
            st.recognitions.push(RecognitionRow {
                deck_id: did,
                event_id: ev_id,
                artist,
                title,
                source: src,
                cells: params[5].clone(),
            });
            send_command_complete(out, "INSERT 0 1");
        } else if sql.starts_with("DELETE FROM public.app_settings") {
            let key = String::from_utf8_lossy(&params[0]).into_owned();
            st.settings.remove(&key);
            send_command_complete(out, "DELETE 1");
        } else {
            let did = String::from_utf8_lossy(&params[0]).into_owned();
            st.decks.remove(&did);
            st.recognitions.retain(|r| r.deck_id != did);
            send_command_complete(out, "DELETE 1");
        }
    }

    fn handle_conn(mut stream: TcpStream, state: &Mutex<DbState>) {
        let mut len_buf = [0u8; 4];
        if stream.read_exact(&mut len_buf).is_err() {
            return;
        }
        let startup_len = i32::from_be_bytes(len_buf) as usize - 4;
        let mut startup = vec![0u8; startup_len];
        stream
            .read_exact(&mut startup)
            .expect("read pg startup body");

        let mut off = 4;
        let mut missing_tables = false;
        let mut read_only = false;
        while startup[off] != 0 {
            let k = read_cstr(&startup, &mut off);
            let v = read_cstr(&startup, &mut off);
            if k == "database" && v == "postgres" {
                missing_tables = true;
            }
            if k == "options" && v.contains("default_transaction_read_only=on") {
                read_only = true;
            }
        }

        let mut out = Vec::new();
        push_msg(&mut out, b'R', &0i32.to_be_bytes());
        push_msg(&mut out, b'K', &[0, 0, 0, 1, 0, 0, 0, 1]);
        send_ready(&mut out);
        stream.write_all(&out).expect("write pg startup");
        out.clear();

        let mut stmts: HashMap<String, String> = HashMap::new();
        let mut bound: (String, Vec<Vec<u8>>) = (String::new(), Vec::new());

        loop {
            let mut hdr = [0u8; 5];
            if stream.read_exact(&mut hdr).is_err() || hdr[0] == b'X' {
                break;
            }
            let body_len = i32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize - 4;
            let mut body = vec![0u8; body_len];
            stream.read_exact(&mut body).expect("read pg body");

            match hdr[0] {
                b'Q' => {
                    if read_only {
                        send_error(
                            &mut out,
                            "25006",
                            "cannot execute in a read-only transaction",
                        );
                    } else {
                        send_command_complete(&mut out, "CREATE INDEX");
                    }
                    send_ready(&mut out);
                }
                b'P' => {
                    let mut p = 0;
                    let name = read_cstr(&body, &mut p);
                    let sql = read_cstr(&body, &mut p);
                    stmts.insert(name, sql);
                    push_msg(&mut out, b'1', &[]);
                }
                b'D' => {
                    let mut p = 1;
                    let name = read_cstr(&body, &mut p);
                    let (param_oids, cols) = describe_sql(&stmts[&name]);
                    let mut pbody = Vec::new();
                    pbody.extend_from_slice(&(param_oids.len() as i16).to_be_bytes());
                    for oid in param_oids {
                        pbody.extend_from_slice(&oid.to_be_bytes());
                    }
                    push_msg(&mut out, b't', &pbody);
                    if cols.is_empty() {
                        push_msg(&mut out, b'n', &[]);
                    } else {
                        let mut rbody = Vec::new();
                        rbody.extend_from_slice(&(cols.len() as i16).to_be_bytes());
                        for (cname, oid) in cols {
                            rbody.extend_from_slice(cname.as_bytes());
                            rbody.push(0);
                            rbody.extend_from_slice(&0i32.to_be_bytes());
                            rbody.extend_from_slice(&0i16.to_be_bytes());
                            rbody.extend_from_slice(&oid.to_be_bytes());
                            rbody.extend_from_slice(&(-1i16).to_be_bytes());
                            rbody.extend_from_slice(&(-1i32).to_be_bytes());
                            rbody.extend_from_slice(&1i16.to_be_bytes());
                        }
                        push_msg(&mut out, b'T', &rbody);
                    }
                }
                b'B' => {
                    let mut p = 0;
                    let _portal = read_cstr(&body, &mut p);
                    let stmt_name = read_cstr(&body, &mut p);
                    let fmt_cnt = i16::from_be_bytes([body[p], body[p + 1]]) as usize;
                    p += 2 + fmt_cnt * 2;
                    let val_cnt = i16::from_be_bytes([body[p], body[p + 1]]) as usize;
                    p += 2;
                    let mut params = Vec::with_capacity(val_cnt);
                    for _ in 0..val_cnt {
                        let vlen =
                            i32::from_be_bytes([body[p], body[p + 1], body[p + 2], body[p + 3]])
                                as usize;
                        p += 4;
                        params.push(body[p..p + vlen].to_vec());
                        p += vlen;
                    }
                    bound = (stmt_name, params);
                    push_msg(&mut out, b'2', &[]);
                }
                b'E' => {
                    execute_sql(
                        state,
                        missing_tables,
                        read_only,
                        &stmts[&bound.0],
                        &bound.1,
                        &mut out,
                    );
                }
                b'C' => {
                    push_msg(&mut out, b'3', &[]);
                }
                _ => {
                    send_ready(&mut out);
                }
            }
            stream.write_all(&out).expect("write pg response");
            out.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_db_roundtrip_suite(url: &str) {
        // Error branches when URL is empty or unreachable and empty-id validation
        assert!(init_schema("").is_err());
        assert!(init_schema("postgres://bad:bad@127.0.0.1:9/none").is_err());
        assert!(load_settings("").is_empty());
        assert!(load_settings("postgres://bad:bad@127.0.0.1:9/none").is_empty());
        assert!(save_setting(url, "  ", "v").is_err());
        assert!(get_deck(url, "").is_err());
        assert!(upsert_deck(url, "", "browser", &json!([{}]), &json!([])).is_err());
        assert!(list_recognitions(url, "").is_err());
        assert!(append_recognition(url, "", &json!({})).is_err());

        init_schema(url).unwrap();

        let run_id = uuid::Uuid::new_v4();
        let pin_key = format!("test_db_pin_{run_id}");
        let bad_deck = format!("test:db:bad:{run_id}");
        let deck1 = format!("test:db:{run_id}");
        let ro_key = format!("test_db_ro_{run_id}");

        // Settings save + upsert + load
        save_setting(url, &pin_key, "111111").unwrap();
        save_setting(url, &pin_key, "424242").unwrap();
        let loaded = load_settings(url);
        assert_eq!(loaded.get(&pin_key).map(String::as_str), Some("424242"));

        // Invalid deck constraint returns DB error cleanly
        assert!(upsert_deck(url, &bad_deck, "invalid_src", &json!([{}]), &json!([])).is_err());

        // Missing deck -> Ok(None), upsert -> Ok(Some)
        assert_eq!(get_deck(url, &deck1).unwrap(), None);
        let cards = json!([{ "name": "Личная", "rows": 4, "cols": 9, "songs": [], "marks": [] }]);
        upsert_deck(url, &deck1, "browser", &cards, &json!([false, true])).unwrap();
        let fetched = get_deck(url, &deck1).unwrap().unwrap();
        assert_eq!(fetched["source"], "browser");
        assert_eq!(fetched["prize_marks"], json!([false, true]));

        // Recognitions append validation + roundtrip
        assert!(append_recognition(url, &deck1, &json!({ "title": "" })).is_err());
        assert!(append_recognition(
            url,
            &deck1,
            &json!({ "id": "not-a-uuid", "artist": "ABBA", "title": "SOS", "source": "Shazam" })
        )
        .is_err());

        let ev_id = uuid::Uuid::new_v4().to_string();
        append_recognition(
            url,
            &deck1,
            &json!({
                "id": ev_id,
                "artist": "ABBA",
                "title": "Dancing Queen",
                "source": "Shazam",
                "cells": ["Личная A1"]
            }),
        )
        .unwrap();
        let recs = list_recognitions(url, &deck1).unwrap();
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0]["title"], "Dancing Queen");

        // Empty/missing event id auto-generates UUID
        append_recognition(
            url,
            &deck1,
            &json!({ "artist": "ABBA", "title": "Waterloo" }),
        )
        .unwrap();
        assert_eq!(list_recognitions(url, &deck1).unwrap().len(), 2);

        // Trigger query errors cleanly against /postgres database (lacks app_settings & zaebingo_* tables)
        let missing_tables_url = url.replacen("/zaebingo_test", "/postgres", 1);
        assert!(load_settings(&missing_tables_url).is_empty());
        assert!(get_deck(&missing_tables_url, &deck1).is_err());
        assert!(list_recognitions(&missing_tables_url, &deck1).is_err());

        // Trigger write error cleanly via read-only transaction option
        let ro_url = format!("{url}?options=-cdefault_transaction_read_only%3Don");
        assert!(init_schema(&ro_url).is_err());
        assert!(save_setting(&ro_url, &ro_key, "v").is_err());

        run_pg(url, move |c| {
            c.execute(
                "DELETE FROM public.app_settings WHERE key = $1",
                &[&pin_key],
            )
            .expect("cleanup setting");
            c.execute("DELETE FROM public.zaebingo_decks WHERE id = $1", &[&deck1])
                .expect("cleanup deck");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn test_postgres_settings_decks_and_recognitions_roundtrip() {
        let mock = mock_pg::MockPgServer::start();
        // Exercise clean EOF handling on immediate disconnect and truncated startup stream
        drop(std::net::TcpStream::connect(mock.addr()));
        {
            use std::io::Write;
            let mut s = std::net::TcpStream::connect(mock.addr()).unwrap();
            s.write_all(&[0, 0, 0, 8, 0, 3, 0, 0]).unwrap();
        }
        for url in std::iter::once(mock.url()).chain(std::env::var("TEST_DATABASE_URL")) {
            run_db_roundtrip_suite(&url);
        }
    }
}
