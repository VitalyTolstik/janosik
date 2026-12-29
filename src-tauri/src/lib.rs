pub(crate) mod api;
pub mod db;
mod events;
mod locale;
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

fn profile_open_error(error: &profile::ProfileError, lang: &str) -> String {
    use profile::ProfileError;

    let startup = |en, ru| locale::startup_in_language(lang, en, ru);
    let message = match error {
        ProfileError::Incomplete => startup(
            "The local profile is incomplete. Keep a copy of the original profile, then restore it from a complete backup.",
            "Локальный профиль неполный. Сохраните копию исходного профиля, затем восстановите его из полной резервной копии.",
        ),
        ProfileError::MissingOriginal => startup(
            "An original attachment is missing. Recover the missing file in your profile or restore from an intact backup before retrying.",
            "Отсутствует исходный файл вложения. Верните файл в профиль или восстановите данные из полной резервной копии и повторите попытку.",
        ),
        ProfileError::DraftUnavailable => startup(
            "Could not safely transfer editor-drafts.json. Check that the previous profile and its regular draft file are accessible. The previous profile was kept.",
            "Не удалось безопасно перенести editor-drafts.json. Проверьте доступ к прежнему профилю и файлу черновиков. Прежний профиль сохранён.",
        ),
        _ => startup("Could not open the local profile.", "Не удалось открыть локальный профиль."),
    };
    format!("{message} ({error})")
}

async fn start<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    root: &std::path::Path,
) -> Result<bool, String> {
    use locale::startup;
    let Some(listener) = api::listen().await.map_err(|e| {
        format!(
            "{} ({e})",
            startup(
                "Could not open a local port.",
                "Не удалось открыть локальный порт."
            )
        )
    })?
    else {
        return Ok(false);
    };
    let profile = profile::Profile::open(root)
        .await
        .map_err(|error| profile_open_error(&error, locale::system_language()))?;
    let profile = std::sync::Arc::new(profile);
    let server = api::serve_profile(listener, profile.clone())
        .await
        .map_err(|e| {
            format!(
                "{} ({e})",
                startup(
                    "Could not start the local server.",
                    "Не удалось запустить локальный сервер."
                )
            )
        })?;
    let tray = tray::install(app).await;
    let stop = server.shutdown_signal();
    app.manage(shutdown::Host::new(app, server, profile.clone(), tray));
    window::open_main(app).map_err(|_| {
        startup(
            "Could not open the Janosik window.",
            "Не удалось открыть окно Janosik.",
        )
        .to_owned()
    })?;
    tokio::spawn(media::maintain_uploads(profile, stop));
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
            window::desktop_save_board_file,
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
