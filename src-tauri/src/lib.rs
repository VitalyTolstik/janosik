pub(crate) mod api;
pub mod db;
mod events;
mod media;
mod notifications;
pub mod policy;
pub mod profile;
mod shutdown;
mod tray;
#[cfg(feature = "webview-smoke")]
#[doc(hidden)]
pub mod webview_smoke;
mod window;

use tauri::Manager;

async fn start<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    root: &std::path::Path,
) -> Result<bool, String> {
    let Some(listener) = api::listen()
        .await
        .map_err(|e| format!("Не удалось открыть локальный порт. {e}"))?
    else {
        return Ok(false);
    };
    let profile = profile::Profile::open(root)
        .await
        .map_err(|e| format!("Не удалось открыть профиль. {e}"))?;
    let profile = std::sync::Arc::new(profile);
    let server = api::serve_profile(listener, profile.clone())
        .await
        .map_err(|e| format!("Не удалось запустить локальный сервер. {e}"))?;
    let tray = tray::install(app, server.session.port).await;
    let stop = server.shutdown_signal();
    app.manage(shutdown::Host::new(app, server, profile.clone(), tray));
    window::open_main(app).map_err(|_| "Не удалось открыть окно Janosik.".to_owned())?;
    // Housekeeping may be retried on the next launch. Never gate the window
    // on directory size, or release the profile lock while cleaning it.
    tokio::spawn(async move {
        let _ = media::collect_orphans(&profile, &stop).await;
    });
    Ok(true)
}

fn profile_identifier(identifier: &str, development: bool) -> String {
    if development {
        format!("{identifier}-dev")
    } else {
        identifier.to_owned()
    }
}

pub fn run() {
    let mut context = tauri::generate_context!();
    let config = context.config_mut();
    config.identifier = profile_identifier(
        &config.identifier,
        cfg!(debug_assertions) || tauri::is_dev(),
    );

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            tray::show(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .on_window_event(tray::window_event)
        .invoke_handler(tauri::generate_handler![
            window::desktop_bootstrap,
            window::open_video,
            shutdown::desktop_listen,
            shutdown::desktop_action,
            shutdown::drafts::desktop_drafts
        ])
        .setup(|app| {
            let root = app.path().app_local_data_dir()?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match start(&handle, &root).await {
                    Ok(true) => {}
                    Ok(false) => handle.exit(0),
                    Err(message) => {
                        api::startup_error(message).await;
                        handle.exit(1);
                    }
                }
            });
            Ok(())
        })
        .build(context)
        .expect("Failed to start Janosik Desktop")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } if app
                .try_state::<shutdown::Host>()
                .is_some_and(|host| host.ready()) =>
            {
                api.prevent_exit();
                shutdown::request(app, shutdown::Goal::Quit);
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => tray::show(app),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_development_and_release_profiles() {
        let id = "io.github.vitalytolstik.janosik";
        assert_eq!(profile_identifier(id, false), id);
        assert_eq!(profile_identifier(id, true), format!("{id}-dev"));
    }
}
