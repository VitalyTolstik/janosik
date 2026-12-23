//! Separate test application. No test command or script is registered by
//! Janosik's normal builder, even in a build with all Cargo features.
use crate::{api, profile::Profile, window};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::{webview::PageLoadEvent, Manager};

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
        app.exit(0);
    } else {
        eprintln!("WebView check failed at step {step}, HTTP {status}");
        app.exit(1);
    }
}

pub fn run(path: std::path::PathBuf) {
    std::fs::create_dir(&path).expect("require a new, empty profile");
    let mut context = tauri::generate_context!();
    context.config_mut().identifier.push_str(".webview-test");
    let app = tauri::Builder::default()
        .manage(AtomicBool::new(false))
        .invoke_handler(tauri::generate_handler![window::desktop_bootstrap])
        .on_page_load(|view, payload| {
            if view.label() == "main" && payload.event() == PageLoadEvent::Finished {
                view.eval(include_str!("webview_smoke/probe.js"))
                    .expect("start WebView check");
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                eprintln!("WebView check timed out");
                handle.exit(2);
            });
            let server = tauri::async_runtime::block_on(async {
                let profile = Profile::open(&path).await.expect("fresh profile");
                let listener = tokio::net::TcpListener::bind(
                    window::API_PORTS
                        .map(|port| std::net::SocketAddr::from(([127, 0, 0, 1], port)))
                        .as_slice(),
                )
                .await
                .expect("free loopback port");
                api::serve(listener, Arc::new(profile)).expect("local server")
            });
            app.manage(server);
            window::main_builder(app.handle())?
                .initialization_script(include_str!("webview_smoke/observe.js"))
                .on_document_title_changed(result)
                .build()?;
            Ok(())
        })
        .build(context)
        .expect("test application");
    let handle = app.handle().clone();
    let code = app.run_return(|_, _| {});
    handle.state::<api::Server>().task.abort();
    assert!(
        handle.state::<AtomicBool>().load(Ordering::SeqCst) && code == 0,
        "WebView verification failed"
    );
    println!(
        "WebView OK: CORS headers, board, attachments, command replay, SSE resync, live UI, key issuance and revocation"
    );
}
