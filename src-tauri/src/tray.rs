//! Native controls keep the original webview and its selection alive.
use crate::{
    db::writer::{tokens, Actor},
    profile::Profile,
    shutdown::{self, Event, Goal, Host},
};
use std::sync::atomic::Ordering;
use tauri::{
    menu::MenuBuilder,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Runtime, WindowEvent,
};

pub(crate) fn owner(profile: &Profile) -> Actor {
    Actor {
        user_id: profile.owner_id().to_owned(),
        token_id: None,
        token_hash: None,
        session_id: None,
    }
}

fn pause<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(host) = app.try_state::<Host>() else {
            return;
        };
        let Some(profile) = host.profile() else {
            return;
        };
        let ok = profile
            .writer()
            .submit_token(tokens::Update {
                actor: owner(&profile),
                change: tokens::Change::PauseAll(None),
            })
            .await
            .is_ok();
        host.send(Event::Paused { ok });
        if !ok {
            show(&app);
        }
    });
}

pub(crate) fn russian() -> bool {
    sys_locale::get_locale().is_some_and(|locale| locale.to_ascii_lowercase().starts_with("ru"))
}

// Building a Linux tray icon alone does not mean an indicator is visible.
// Check the local session bus again before hiding, in case the shell exited.
#[cfg(target_os = "linux")]
async fn supported() -> bool {
    let check = async {
        let bus = zbus::Connection::session().await?;
        let watcher = zbus::Proxy::new(
            &bus,
            "org.kde.StatusNotifierWatcher",
            "/StatusNotifierWatcher",
            "org.kde.StatusNotifierWatcher",
        )
        .await?;
        watcher
            .get_property::<bool>("IsStatusNotifierHostRegistered")
            .await
    };
    matches!(
        tokio::time::timeout(std::time::Duration::from_secs(1), check).await,
        Ok(Ok(true))
    )
}

#[cfg(not(target_os = "linux"))]
async fn supported() -> bool {
    true
}

pub(crate) async fn install<R: Runtime>(app: &AppHandle<R>, port: u16) -> bool {
    let Some(icon) = app.default_window_icon().cloned() else {
        return false;
    };
    if !supported().await {
        return false;
    }
    let (open, stop, exit) = if russian() {
        ("Открыть", "Приостановить агентов", "Выход")
    } else {
        ("Open", "Pause agents", "Quit")
    };
    let Ok(menu) = MenuBuilder::new(app)
        .text("jd-open", open)
        .text("jd-pause", stop)
        .separator()
        .text("jd-quit", exit)
        .build()
    else {
        return false;
    };
    TrayIconBuilder::with_id("janosik")
        .icon(icon)
        .tooltip(format!("Janosik · API 127.0.0.1:{port}"))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "jd-open" => show(app),
            "jd-pause" => pause(app),
            "jd-quit" => shutdown::request(app, Goal::Quit),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show(tray.app_handle());
            }
        })
        .build(app)
        .is_ok()
}

pub(crate) fn show<R: Runtime>(app: &AppHandle<R>) {
    reveal(app, true);
}

// Hiding the parent HWND alone leaves WebView2's compositor running.
// Suspend is optional. Retain the same controller even on older runtimes.
#[cfg(windows)]
#[derive(Clone, Copy)]
enum Renderer {
    Hide,
    Reveal,
    WakeForQuit,
}

#[cfg(windows)]
fn renderer<R: Runtime>(window: &tauri::WebviewWindow<R>, action: Renderer) {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::ICoreWebView2_3, TrySuspendCompletedHandler,
    };
    use windows_core::{Interface, BOOL};

    let Some(host) = window.try_state::<Host>() else {
        return;
    };
    let visibility = host.change_visibility();
    let current = visibility.clone();

    // SAFETY: with_webview runs on WebView2's owning UI thread. No COM
    // interface leaves this callback. WebView2 owns the completion handler.
    let _ = window.with_webview(move |platform| unsafe {
        if current.is_cancelled() {
            return;
        }
        let controller = platform.controller();
        match action {
            Renderer::Hide => {
                let _ = controller.SetIsVisible(false);
            }
            Renderer::Reveal | Renderer::WakeForQuit => {
                let view = controller
                    .CoreWebView2()
                    .and_then(|view| view.cast::<ICoreWebView2_3>());
                if let Ok(view) = view {
                    let _ = view.Resume();
                }
                if matches!(action, Renderer::Reveal) {
                    let _ = controller.SetIsVisible(true);
                }
            }
        }
    });
    if !matches!(action, Renderer::Hide) {
        return;
    }
    // Let brief hides reuse the renderer's resources. A new visibility
    // request invalidates both the timer and any queued UI-thread work.
    let window = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = visibility.cancelled() => return,
            _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
        }
        if !matches!(window.is_visible(), Ok(false)) {
            return;
        }
        // SAFETY: the controller and the COM completion handler stay on the
        // owning thread. The writable BOOL lives for the IsVisible query.
        let _ = window.with_webview(move |platform| unsafe {
            if visibility.is_cancelled() {
                return;
            }
            let controller = platform.controller();
            let mut visible = BOOL::default();
            if controller.IsVisible(&mut visible).is_err() || visible.as_bool() {
                return;
            }
            let view = controller
                .CoreWebView2()
                .and_then(|view| view.cast::<ICoreWebView2_3>());
            if let Ok(view) = view {
                let done = TrySuspendCompletedHandler::create(Box::new(|_, _| Ok(())));
                let _ = view.TrySuspend(&done);
            }
        });
    });
}

#[cfg(windows)]
pub(crate) fn wake_for_quit<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        renderer(&window, Renderer::WakeForQuit);
    }
}

pub(crate) fn reveal<R: Runtime>(app: &AppHandle<R>, focus: bool) {
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(windows)]
        renderer(&window, Renderer::Reveal);
        let _ = window.show();
        let _ = window.unminimize();
        if focus {
            let _ = window.set_focus();
        }
        if let Some(host) = app.try_state::<Host>() {
            host.send(Event::Resume);
        }
    }
}

pub(crate) async fn conceal<R: Runtime>(app: &AppHandle<R>, goal: Goal) -> bool {
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    if goal == Goal::Hide && app.state::<Host>().tray && supported().await && window.hide().is_ok()
    {
        #[cfg(windows)]
        renderer(&window, Renderer::Hide);
        return true;
    }
    window.minimize().is_ok()
}

fn close_goal(tray: bool, background: bool) -> Goal {
    if !tray {
        Goal::Minimize
    } else if background {
        Goal::Hide
    } else {
        Goal::Quit
    }
}

pub(crate) fn window_event<R: Runtime>(window: &tauri::Window<R>, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }
    let Some(host) = window.try_state::<Host>().filter(|host| host.ready()) else {
        return;
    };
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            shutdown::request(
                window.app_handle(),
                close_goal(host.tray, host.background.load(Ordering::Acquire)),
            );
        }
        WindowEvent::Focused(true) => {
            host.send(Event::Resume);
        }
        _ => {}
    }
}

#[cfg(test)]
#[test]
fn close_can_never_strand_a_window_without_an_indicator() {
    assert!(close_goal(true, true) == Goal::Hide);
    assert!(close_goal(true, false) == Goal::Quit);
    assert!(close_goal(false, true) == Goal::Minimize);
    assert!(close_goal(false, false) == Goal::Minimize);
}
