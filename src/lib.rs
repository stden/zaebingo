pub mod app;
pub mod config;
pub mod db;
pub mod mcp;
pub mod ocr;
pub mod shazam;
pub mod signature;

use std::sync::Arc;
use std::time::Duration;

use crate::app::{build_router, run_server, AppState};
use crate::config::{Settings, SlidingWindowRateLimiter};

pub async fn run_cli() {
    let settings = Settings::load();
    let bind_addr = settings.bind_addr.clone();
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .expect("failed to build HTTP client");

    let state = Arc::new(AppState {
        settings,
        limiter: SlidingWindowRateLimiter::new(),
        http,
    });

    let listener = tokio::net::TcpListener::bind(&bind_addr)
        .await
        .expect("failed to bind TCP listener");
    eprintln!("[zb-server] Rust Axum listening on http://{}", bind_addr);

    run_server(listener, build_router(state), shutdown_signal()).await;
}

async fn shutdown_signal() {
    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("failed to install SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {},
        _ = sigterm.recv() => {},
    }
    eprintln!("[zb-server] shutdown signal received");
}
