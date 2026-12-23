//! Separate test application. No test command or script is registered by
//! Janosik's normal builder, even in a build with all Cargo features.
use crate::{api, profile::Profile, shutdown, tray, window};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::{webview::PageLoadEvent, Manager};

mod startup_benchmark;
pub use startup_benchmark::{delivery, prepare, startup};

#[cfg(windows)]
mod lifecycle;

// Do not give the smoke application any extra IPC permissions.
fn result(window: tauri::WebviewWindow, title: String) {
    let Some((step, status)) = title
        .strip_prefix("JD-probe-")
        .and_then(|v| v.split_once('-'))
    else {
        return;
    };
    let (Ok(step), Ok(status)) = (step.parse::<u8>(), status.parse::<u16>()) else {
        return;
    };
    let app = window.app_handle();
    if step == 0 && status == 200 {
        app.state::<AtomicBool>().store(true, Ordering::SeqCst);
        shutdown::request(app, shutdown::Goal::Quit);
    } else {
        eprintln!("WebView check failed at step {step}, HTTP {status}");
        app.exit(1);
    }
}

pub fn run(path: PathBuf) {
    smoke(path, None);
}

#[cfg(windows)]
pub fn run_lifecycle(path: PathBuf, measure: bool) {
    smoke(path, Some(if measure { 300 } else { 10 }));
}

fn smoke(path: PathBuf, idle_seconds: Option<u64>) {
    std::fs::create_dir(&path).expect("require a new, empty profile");
    let reopen = path.clone();
    let mut context = tauri::generate_context!();
    context.config_mut().identifier.push_str(".webview-test");
    let app = tauri::Builder::default()
        .manage(AtomicBool::new(false))
        .plugin(tauri_plugin_notification::init())
        .on_window_event(tray::window_event)
        .invoke_handler(tauri::generate_handler![
            window::desktop_bootstrap,
            shutdown::desktop_listen,
            shutdown::desktop_action,
            shutdown::drafts::desktop_drafts
        ])
        .on_page_load(|view, payload| {
            if view.label() == "main" && payload.event() == PageLoadEvent::Finished {
                view.eval(include_str!("webview_smoke/probe.js"))
                    .expect("start WebView check");
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let timeout = idle_seconds.map_or(60, |seconds| seconds + 120);
                tokio::time::sleep(std::time::Duration::from_secs(timeout)).await;
                eprintln!("WebView check timed out");
                handle.exit(2);
            });
            let host = tauri::async_runtime::block_on(async {
                let profile = Arc::new(Profile::open(&path).await.expect("fresh profile"));
                let listener = tokio::net::TcpListener::bind(
                    window::API_PORTS
                        .map(|port| std::net::SocketAddr::from(([127, 0, 0, 1], port)))
                        .as_slice(),
                )
                .await
                .expect("free loopback port");
                let server = api::serve_profile(listener, profile.clone())
                    .await
                    .expect("local server");
                let tray = idle_seconds.is_some()
                    && tray::install(app.handle(), server.session.port).await;
                assert!(idle_seconds.is_none() || tray, "native tray is unavailable");
                shutdown::Host::new(app.handle(), server, profile, tray)
            });
            app.manage(host);
            let builder = window::main_builder(app.handle())?
                .initialization_script(include_str!("webview_smoke/observe.js"));
            #[cfg(windows)]
            let builder = builder.data_directory(path.join("webview"));
            #[cfg(windows)]
            if let Some(seconds) = idle_seconds {
                app.manage(lifecycle::Probe::new(seconds));
                builder
                    .focused(false)
                    .position(-20_000.0, -20_000.0)
                    .initialization_script(include_str!("webview_smoke/lifecycle.js"))
                    .on_document_title_changed(lifecycle::step)
                    .build()?;
                return Ok(());
            }
            builder.on_document_title_changed(result).build()?;
            Ok(())
        })
        .build(context)
        .expect("test application");
    let handle = app.handle().clone();
    let code = app.run_return(|_, _| {});
    assert!(
        handle.state::<AtomicBool>().load(Ordering::SeqCst)
            && code == 0
            && handle.state::<shutdown::Host>().profile().is_none(),
        "WebView verification failed"
    );
    tauri::async_runtime::block_on(async {
        let profile = Profile::open(&reopen).await.expect("released profile lock");
        let title: String = sqlx::query_scalar("SELECT title FROM Card WHERE id='probe'")
            .fetch_one(&profile.pool)
            .await
            .expect("persisted card");
        if idle_seconds.is_some() {
            assert_eq!(title, "Lifecycle quit");
            let writes: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM Command WHERE type='UPDATE_CARD'")
                    .fetch_one(&profile.pool)
                    .await
                    .expect("recorded title writes");
            assert_eq!(writes, 2, "one save per distinct edit");
        } else {
            assert_eq!(title, "WebView live card");
        }
        profile.close().await;
    });
    #[cfg(windows)]
    if idle_seconds.is_some() {
        handle.state::<lifecycle::Probe>().report();
        return;
    }
    println!(
        "WebView OK: CORS headers, board, attachments, command replay, SSE resync, live UI, key issuance and revocation, shutdown and restart"
    );
}
