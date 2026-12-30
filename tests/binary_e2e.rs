use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::time::Duration;

#[tokio::test]
async fn test_binary_starts_serves_health_and_shuts_down_on_sigterm() {
    let probe = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let bin = env!("CARGO_BIN_EXE_zb-server");
    let mut child = Command::new(bin)
        .env("BIND_ADDR", format!("127.0.0.1:{port}"))
        .env("DATABASE_URL", "")
        .env("ZAEBINGO_PIN", "123456")
        .env("OPENAI_API_KEY", "")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn zb-server");

    let client = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{port}/health");
    let mut healthy = false;
    for _ in 0..40 {
        if let Ok(resp) = client.get(&url).send().await {
            if resp.status() == 200 {
                healthy = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(healthy, "binary failed to become healthy");

    // Send SIGTERM so shutdown_signal() runs cleanly and binary exits 0
    let pid = child.id().to_string();
    let kill_status = Command::new("kill")
        .args(["-TERM", &pid])
        .status()
        .expect("send SIGTERM");
    assert!(kill_status.success());

    let exit_status = child.wait().expect("wait child");
    assert!(
        exit_status.success(),
        "expected clean exit 0, got {:?}",
        exit_status
    );
}

#[tokio::test]
async fn test_binary_shuts_down_cleanly_on_sigint() {
    let probe = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let bin = env!("CARGO_BIN_EXE_zb-server");
    let mut child = Command::new(bin)
        .env("BIND_ADDR", format!("127.0.0.1:{port}"))
        .env("DATABASE_URL", "")
        .env("ZAEBINGO_PIN", "")
        .env("OPENAI_API_KEY", "")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn zb-server");

    let client = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{port}/health");
    for _ in 0..40 {
        if let Ok(resp) = client.get(&url).send().await {
            if resp.status() == 200 {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let pid = child.id().to_string();
    assert!(Command::new("kill")
        .args(["-INT", &pid])
        .status()
        .unwrap()
        .success());
    let exit_status = child.wait().expect("wait child");
    assert!(
        exit_status.success(),
        "expected clean exit 0 on SIGINT, got {:?}",
        exit_status
    );
}
