use serde::Serialize;
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, Runtime, Url, WebviewWindow,
    WebviewWindowBuilder,
};

pub(crate) const API_PORTS: [u16; 3] = [3847, 3848, 3849];

#[cfg(test)]
mod tests;

// This state is installed only when the API owns a listening socket. The
// preview can run without it and must never guess a port or issue credentials.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopSession {
    pub(crate) port: u16,
    pub(crate) access_token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopBootstrap {
    #[serde(flatten)]
    session: DesktopSession,
    mcp_endpoint_changed: bool,
    native_export: bool,
}

fn trusted_origin(url: &Url, development: bool) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let origin = (url.scheme(), url.host_str(), url.port());
    if development {
        origin == ("http", Some("127.0.0.1"), Some(1420))
    } else if cfg!(target_os = "windows") {
        origin == ("http", Some("tauri.localhost"), None)
    } else {
        origin == ("tauri", Some("localhost"), None)
    }
}

pub(crate) fn trusted_main<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), &'static str> {
    if window.label() != "main"
        || !trusted_origin(
            &window.url().map_err(|_| "untrusted_window")?,
            tauri::is_dev(),
        )
    {
        return Err("untrusted_window");
    }
    Ok(())
}

fn bootstrap(api: &crate::api::Server) -> Option<DesktopBootstrap> {
    (!api.task.is_finished()
        && API_PORTS.contains(&api.session.port)
        && !api.session.access_token.is_empty())
    .then(|| DesktopBootstrap {
        session: api.session.clone(),
        mcp_endpoint_changed: api.mcp_endpoint_changed,
        native_export: cfg!(target_os = "linux"),
    })
}

#[tauri::command]
pub(crate) fn desktop_bootstrap<R: Runtime>(
    window: WebviewWindow<R>,
) -> Result<DesktopBootstrap, &'static str> {
    trusted_main(&window)?;
    #[cfg(any(test, feature = "webview-smoke"))]
    if let Some(api) = window.try_state::<crate::api::Server>() {
        return bootstrap(&api).ok_or("api_not_ready");
    }
    window
        .try_state::<crate::shutdown::Host>()
        .and_then(|host| host.api(bootstrap))
        .flatten()
        .ok_or("api_not_ready")
}

#[tauri::command]
pub(crate) async fn open_video<R: Runtime>(
    window: WebviewWindow<R>,
    attachment_id: String,
) -> Result<(), &'static str> {
    desktop_bootstrap(window.clone())?;
    let profile = window
        .try_state::<crate::shutdown::Host>()
        .and_then(|host| host.profile())
        .ok_or("api_not_ready")?;
    crate::media::open_video(profile, attachment_id)
        .await
        .map_err(|_| "video_unavailable")
}

#[tauri::command]
pub(crate) async fn desktop_save_board_file<R: Runtime>(
    window: WebviewWindow<R>,
    board_id: String,
    filename: String,
    local: bool,
) -> Result<bool, crate::api::SaveError> {
    use crate::api::SaveError;
    desktop_bootstrap(window.clone()).map_err(|_| SaveError::Unavailable)?;
    let profile = window
        .try_state::<crate::shutdown::Host>()
        .and_then(|host| host.profile())
        .ok_or(SaveError::Unavailable)?;
    crate::api::save_board_file(&window, profile, &board_id, &filename, local).await
}

pub(crate) fn open_main<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<WebviewWindow<R>, Box<dyn std::error::Error>> {
    Ok(main_builder(app)?.build()?)
}

pub(crate) fn main_builder<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<WebviewWindowBuilder<'_, R, AppHandle<R>>, Box<dyn std::error::Error>> {
    let main = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .ok_or("Missing main window configuration")?;
    Ok(WebviewWindowBuilder::from_config(app, main)?
        .on_navigation(|url| trusted_origin(url, tauri::is_dev()))
        .on_new_window(|_, _| NewWindowResponse::Deny))
}
