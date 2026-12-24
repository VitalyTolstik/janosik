//! Closing the window and quitting the application are separate operations.
//! Only a positive reply from the current main document can commit an exit.
pub(crate) mod drafts;
#[cfg(test)]
mod tests;

use crate::{api::Server, notifications, profile::Profile, tray, window};
use serde::{Deserialize, Serialize};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, Manager, Runtime, WebviewWindow};
use tokio::sync::oneshot;

struct Running {
    api: Server,
    profile: Arc<Profile>,
    reminders: tokio::task::JoinHandle<()>,
}

impl Running {
    async fn stop(self) {
        self.reminders.abort();
        let _ = self.reminders.await;
        self.api.shutdown().await;
        close_profile(self.profile).await;
    }
}

async fn close_profile(mut profile: Arc<Profile>) {
    // A media operation or a detached MCP call can outlive its HTTP
    // connection. Do not release the writer lock under its feet.
    loop {
        match Arc::try_unwrap(profile) {
            Ok(profile) => return profile.close().await,
            Err(live) => profile = live,
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[derive(Clone, Copy, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Goal {
    Hide,
    Minimize,
    Quit,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Event {
    Prepare { id: String, goal: Goal },
    Resume,
    Failed { goal: Goal },
    Paused { ok: bool },
}

struct Pending {
    id: String,
    reply: oneshot::Sender<bool>,
}

#[derive(Default)]
struct Controller {
    channel: Option<Channel<Event>>,
    pending: Option<Pending>,
    busy: bool,
    #[cfg(windows)]
    visibility: tokio_util::sync::CancellationToken,
}

impl Controller {
    fn answer(&mut self, id: &str, saved: bool) -> Result<(), &'static str> {
        let Some(pending) = self.pending.take_if(|pending| pending.id == id) else {
            return Err("expired_request");
        };
        pending.reply.send(saved).map_err(|_| "expired_request")
    }
}

pub(crate) struct Host {
    running: Mutex<Option<Running>>,
    controller: Mutex<Controller>,
    pub(crate) tray: bool,
    pub(crate) background: AtomicBool,
    pub(crate) notifications: AtomicBool,
    drafts: tokio::sync::Mutex<()>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Host {
    pub(crate) fn new<R: Runtime>(
        app: &AppHandle<R>,
        api: Server,
        profile: Arc<Profile>,
        tray: bool,
    ) -> Self {
        let reminders = notifications::start(app.clone(), Arc::downgrade(&profile));
        Self {
            running: Mutex::new(Some(Running {
                api,
                profile,
                reminders,
            })),
            controller: Mutex::default(),
            tray,
            background: AtomicBool::new(true),
            notifications: AtomicBool::new(false),
            drafts: tokio::sync::Mutex::new(()),
        }
    }

    pub(crate) fn api<T>(&self, f: impl FnOnce(&Server) -> T) -> Option<T> {
        lock(&self.running).as_ref().map(|r| f(&r.api))
    }

    pub(crate) fn profile(&self) -> Option<Arc<Profile>> {
        lock(&self.running).as_ref().map(|r| r.profile.clone())
    }

    pub(crate) fn send(&self, event: Event) -> bool {
        let channel = {
            let controller = lock(&self.controller);
            // A focus change during a flush is not a reopen. Once conceal
            // completes, Resume is valid even if JS still awaits its ACK.
            if controller.busy && matches!(event, Event::Resume) {
                return false;
            }
            controller.channel.clone()
        };
        channel.is_some_and(|channel| channel.send(event).is_ok())
    }

    pub(crate) fn ready(&self) -> bool {
        lock(&self.controller).channel.is_some()
    }

    #[cfg(windows)]
    pub(crate) fn change_visibility(&self) -> tokio_util::sync::CancellationToken {
        let mut controller = lock(&self.controller);
        std::mem::take(&mut controller.visibility).cancel();
        controller.visibility.clone()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    tray: bool,
    background: bool,
    notifications: bool,
    port: u16,
    earlier_drafts_retained: bool,
}

#[tauri::command]
pub(crate) fn desktop_listen<R: Runtime>(
    window: WebviewWindow<R>,
    events: Channel<Event>,
) -> Result<Status, &'static str> {
    window::trusted_main(&window)?;
    let host = window.try_state::<Host>().ok_or("api_not_ready")?;
    let port = host.api(|api| api.session.port).ok_or("api_not_ready")?;
    let profile = host.profile().ok_or("api_not_ready")?;
    lock(&host.controller).channel = Some(events);
    Ok(Status {
        tray: host.tray,
        background: host.tray && host.background.load(Ordering::Acquire),
        notifications: host.notifications.load(Ordering::Acquire),
        port,
        earlier_drafts_retained: std::fs::symlink_metadata(
            profile
                .root()
                .join(crate::profile::storage::DRAFTS_RETAINED),
        )
        .is_ok_and(|meta| meta.is_file() && !crate::profile::storage::link(&meta)),
    })
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Action {
    Answer { id: String, saved: bool },
    Background { enabled: bool },
    Notifications { enabled: bool },
    Request { goal: Goal },
}

#[tauri::command]
pub(crate) fn desktop_action<R: Runtime>(
    window: WebviewWindow<R>,
    action: Action,
) -> Result<(), &'static str> {
    window::trusted_main(&window)?;
    let host = window.try_state::<Host>().ok_or("api_not_ready")?;
    match action {
        Action::Answer { id, saved } => lock(&host.controller).answer(&id, saved)?,
        Action::Background { enabled } => {
            if enabled && !host.tray {
                return Err("tray_unavailable");
            }
            host.background.store(enabled, Ordering::Release);
        }
        Action::Notifications { enabled } => {
            if enabled && !notifications::allow(window.app_handle()) {
                return Err("notifications_disabled");
            }
            host.notifications.store(enabled, Ordering::Release);
        }
        Action::Request { goal } => request(window.app_handle(), goal),
    }
    Ok(())
}

pub(crate) fn request<R: Runtime>(app: &AppHandle<R>, goal: Goal) {
    let Some(host) = app.try_state::<Host>() else {
        return;
    };
    let id = cuid2::create_id();
    let (reply, result) = oneshot::channel();
    {
        let mut controller = lock(&host.controller);
        if controller.busy {
            return;
        }
        controller.busy = true;
        controller.pending = Some(Pending {
            id: id.clone(),
            reply,
        });
    }
    if goal == Goal::Quit {
        host.api(|api| api.set_quitting(true));
        // The save handshake also runs when Quit comes from the tray.
        #[cfg(windows)]
        tray::wake_for_quit(app);
    }
    let sent = host.send(Event::Prepare { id, goal });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let host = app.state::<Host>();
        let ok = sent
            && matches!(
                tokio::time::timeout(Duration::from_secs(12), result).await,
                Ok(Ok(true))
            );
        if goal == Goal::Quit && ok {
            let running = lock(&host.running).take();
            if let Some(running) = running {
                running.stop().await;
            }
            app.exit(0);
            return;
        }
        if goal == Goal::Quit {
            host.api(|api| api.set_quitting(false));
        }
        let hidden = ok && tray::conceal(&app, goal).await;
        {
            let mut controller = lock(&host.controller);
            controller.pending = None;
            controller.busy = false;
        }
        if !hidden {
            tray::show(&app);
            host.send(Event::Failed { goal });
        }
    });
}
