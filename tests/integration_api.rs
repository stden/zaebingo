use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

async fn spawn_zb_server() -> (String, ChildGuard) {
    let probe = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let bin = env!("CARGO_BIN_EXE_zb-server");
    let child = Command::new(bin)
        .env("BIND_ADDR", format!("127.0.0.1:{port}"))
        .env("DATABASE_URL", "")
        .env("PUBLIC_BASE_URL", "https://example.test")
        .env("ZAEBINGO_PIN", "123456")
        .env("OPENAI_API_KEY", "")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn zb-server");

    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    let mut ready = false;
    for _ in 0..40 {
        if let Ok(resp) = client.get(format!("{base}/health")).send().await {
            if resp.status() == 200 {
                ready = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ready, "zb-server did not become healthy at {base}");
    (base, ChildGuard(child))
}

#[tokio::test]
async fn integration_health_config_pin_verify_and_mcp_endpoints() {
    let (base, _guard) = spawn_zb_server().await;
    let client = reqwest::Client::new();

    // /health
    let health = client.get(format!("{base}/health")).send().await.unwrap();
    assert_eq!(health.status(), 200);
    assert_eq!(health.json::<Value>().await.unwrap()["status"], "ok");

    // /api/config
    let cfg = client
        .get(format!("{base}/api/config"))
        .send()
        .await
        .unwrap();
    assert_eq!(cfg.status(), 200);
    let cfg_json: Value = cfg.json().await.unwrap();
    assert_eq!(cfg_json["backend"], "rust-axum");
    assert_eq!(cfg_json["pin_required"], true);
    assert_eq!(cfg_json["shazam_available"], true);
    assert_eq!(cfg_json["ocr_available"], false);
    assert_eq!(cfg_json["db_enabled"], false);

    // /api/pin/verify rejects wrong PIN and accepts valid PIN
    let bad_pin = client
        .post(format!("{base}/api/pin/verify"))
        .json(&json!({ "pin": "000000" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_pin.status(), 401);

    let ok_pin = client
        .post(format!("{base}/api/pin/verify"))
        .json(&json!({ "pin": "123456" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_pin.status(), 200);

    // Protected routes require X-Access-Pin and validate inputs cleanly
    assert_eq!(
        client
            .get(format!("{base}/api/decks/player:default"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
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
            .post(format!("{base}/api/scan-card"))
            .multipart(reqwest::multipart::Form::new())
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        client
            .post(format!("{base}/api/recognize"))
            .multipart(reqwest::multipart::Form::new())
            .send()
            .await
            .unwrap()
            .status(),
        401
    );

    // Authenticated requests behave properly
    assert_eq!(
        client
            .get(format!("{base}/api/decks/player:default"))
            .header("X-Access-Pin", "123456")
            .send()
            .await
            .unwrap()
            .status(),
        503
    );
    let empty_search = client
        .get(format!("{base}/api/shazam/search?q="))
        .header("X-Access-Pin", "123456")
        .send()
        .await
        .unwrap();
    assert_eq!(empty_search.status(), 200);
    assert_eq!(
        empty_search.json::<Value>().await.unwrap()["results"],
        json!([])
    );
    let empty_scan_form = reqwest::multipart::Form::new();
    assert_eq!(
        client
            .post(format!("{base}/api/scan-card"))
            .header("X-Access-Pin", "123456")
            .multipart(empty_scan_form)
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    let empty_rec_form = reqwest::multipart::Form::new();
    assert_eq!(
        client
            .post(format!("{base}/api/recognize"))
            .header("X-Access-Pin", "123456")
            .multipart(empty_rec_form)
            .send()
            .await
            .unwrap()
            .status(),
        400
    );

    // /mcp full protocol & real simultaneous ЗаеБинго rules roundtrip
    let mcp_url = format!("{base}/mcp");
    let mcp_get = client.get(&mcp_url).send().await.unwrap();
    assert_eq!(mcp_get.status(), 405);

    let mcp_init = client
        .post(&mcp_url)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_init.status(), 200);
    assert_eq!(mcp_init.json::<Value>().await.unwrap()["jsonrpc"], "2.0");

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

    let ping = client
        .post(&mcp_url)
        .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ping.status(), 200);

    let tools = client
        .post(&mcp_url)
        .json(&json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(tools["result"]["tools"].as_array().unwrap().len(), 5);

    let rules = client
        .post(&mcp_url)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "get_rules", "arguments": {} }
        }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let rules_text = rules["result"]["content"][0]["text"].as_str().unwrap();
    assert!(rules_text.contains("Да, детка!"));
    assert!(rules_text.contains("Аллилуйя!"));
    assert!(rules_text.contains("Пустая клетка"));
    assert!(rules_text.contains("https://example.test/mcp"));

    let imported = client
        .post(&mcp_url)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "import_cards",
                "arguments": {
                    "cards": [
                        { "name": "Личная 4x9", "rows": 4, "cols": 9, "songs": ["ABBA — SOS"] }
                    ]
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert!(imported["result"]["structuredContent"]["url"]
        .as_str()
        .unwrap()
        .starts_with("https://example.test/#cards="));

    let bad_import = client
        .post(&mcp_url)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": { "name": "import_cards", "arguments": { "cards": [] } }
        }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(bad_import["error"]["code"], -32602);

    let chk = client
        .post(&mcp_url)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "check_cards",
                "arguments": {
                    "query": "abba",
                    "prize_marks": [true, true, true, true],
                    "cards": [
                        {
                            "name": "Личная 4x9",
                            "rows": 4,
                            "cols": 9,
                            "songs": (1..=36).map(|n| if n == 1 { "ABBA — SOS".to_string() } else { format!("S{n}") }).collect::<Vec<_>>(),
                            "marked": [1, 10, 19, 28, 13, 14, 15, 22, 23, 24]
                        },
                        {
                            "name": "Командная 5x5",
                            "rows": 5,
                            "cols": 5,
                            "songs": (1..=25).map(|n| format!("T{n}")).collect::<Vec<_>>(),
                            "marked": [1, 2, 3, 4, 5]
                        }
                    ]
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let sc = &chk["result"]["structuredContent"];
    assert_eq!(sc["matches"].as_array().unwrap().len(), 1);
    assert_eq!(sc["progress"][0]["won"], true);
    assert_eq!(sc["progress"][0]["active_cries"], json!(["В яблочко!"]));
    // Row 1 alone on 5x5 team sheet gives NO prize!
    assert_eq!(sc["progress"][1]["won"], false);

    let unk_tool = client
        .post(&mcp_url)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": { "name": "nonexistent", "arguments": {} }
        }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(unk_tool["error"]["code"], -32602);

    let unk_method = client
        .post(&mcp_url)
        .json(&json!({ "jsonrpc": "2.0", "id": 9, "method": "missing/method" }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(unk_method["error"]["code"], -32601);

    // Static assets & 404 fallback
    let index = client.get(format!("{base}/")).send().await.unwrap();
    assert_eq!(index.status(), 200);
    let html = index.text().await.unwrap();
    assert!(html.contains("<html"));
    assert!(html.contains("/assets/"));

    assert_eq!(
        client
            .get(format!("{base}/manifest.webmanifest"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        client
            .get(format!("{base}/icon.svg"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        client
            .get(format!("{base}/definitely-not-existing"))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
}
