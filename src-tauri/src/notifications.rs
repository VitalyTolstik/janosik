//! Reminders use the normal inbox transaction and event. There is only one
//! native delivery path, and native previews never contain workspace content.
use crate::{
    db::writer::{inbox, WriteError},
    events::{Delivery, Target},
    profile::Profile,
    shutdown::Host,
    tray,
};
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::{
    collections::VecDeque,
    sync::{atomic::Ordering, Weak},
    time::Duration,
};
use tauri::{plugin::PermissionState, AppHandle, Manager, Runtime};
use tauri_plugin_notification::NotificationExt;

const DAY: i64 = 24 * 60 * 60 * 1000;

pub(crate) async fn due(
    db: &mut SqliteConnection,
    user: &str,
    now: i64,
) -> Result<Value, WriteError> {
    // The local owner also owns unassigned cards. Ignore archived and done
    // cards; the last live column is the fallback when no live Done is set.
    let updated = sqlx::query(
        "WITH candidates AS (
           SELECT k.id,c.boardId,k.dueDate,
                  'card.due:' || k.id || ':' || k.dueDate || ':' || ?1 AS dedupKey
           FROM Card k JOIN [Column] c ON c.id=k.columnId JOIN Board b ON b.id=c.boardId
           WHERE k.dueDate BETWEEN ?2 AND ?3
             AND k.deletedAt IS NULL AND k.archivedAt IS NULL AND c.deletedAt IS NULL
             AND (k.assigneeId IS NULL OR k.assigneeId=?1)
             AND b.archivedAt IS NULL AND b.deletedAt IS NULL
             AND NOT EXISTS (
               WITH live AS (
                 SELECT x.id FROM json_each(b.workflow,'$.doneColumnIds') d
                 JOIN [Column] x ON x.id=d.value AND x.boardId=b.id AND x.deletedAt IS NULL
               )
               SELECT 1 FROM live WHERE id=c.id
               UNION ALL SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM live)
                 AND c.id=(SELECT id FROM [Column] WHERE boardId=b.id AND deletedAt IS NULL
                           ORDER BY position DESC,id DESC LIMIT 1)
             )
         )
         INSERT INTO AttentionNotification(id,userId,boardId,cardId,type,dedupKey,title,data,createdAt)
         SELECT lower(hex(randomblob(16))),?1,d.boardId,d.id,'card.due',d.dedupKey,
                CASE WHEN u.locale LIKE 'ru%' THEN 'Срок карточки наступит в ближайшие сутки'
                     ELSE 'Card due in the next 24 hours' END,
                json_object('cardId',d.id,'dueDate',d.dueDate),?2
         FROM candidates d JOIN User u ON u.id=?1
         WHERE NOT EXISTS (SELECT 1 FROM AttentionNotification n WHERE n.dedupKey=d.dedupKey)
         ORDER BY d.dueDate,d.id LIMIT 64
         ON CONFLICT(dedupKey) DO NOTHING"
    ).bind(user).bind(now).bind(now.saturating_add(DAY)).execute(db).await?.rows_affected();
    Ok(json!({"updated":updated}))
}

pub(crate) fn allow<R: Runtime>(app: &AppHandle<R>) -> bool {
    matches!(
        app.notification().request_permission(),
        Ok(PermissionState::Granted)
    )
}

#[derive(Default)]
struct Previews(VecDeque<String>);

impl Previews {
    fn accept(&mut self, frame: &str, enabled: bool, focused: bool) -> bool {
        let Ok(payload) = serde_json::from_str::<Value>(frame) else {
            return false;
        };
        let Some(id) = payload["item"]["id"].as_str() else {
            return false;
        };
        if payload["type"] != "notification.created"
            || id.is_empty()
            || id.len() > 512
            || self.0.iter().any(|seen| seen == id)
        {
            return false;
        }
        if self.0.len() >= 512 {
            self.0.pop_front();
        }
        self.0.push_back(id.to_owned());
        enabled && !focused && payload["item"]["readAt"].is_null()
    }

    fn receive<R: Runtime>(&mut self, app: &AppHandle<R>, frame: &str) {
        let enabled = app
            .try_state::<Host>()
            .is_some_and(|host| host.notifications.load(Ordering::Acquire));
        let focused = app.get_webview_window("main").is_none_or(|w| {
            w.is_visible().unwrap_or(true)
                && !w.is_minimized().unwrap_or(false)
                && w.is_focused().unwrap_or(true)
        });
        if self.accept(frame, enabled, focused)
            && matches!(
                app.notification().permission_state(),
                Ok(PermissionState::Granted)
            )
        {
            let body = if tray::russian() {
                "Новые события во входящих"
            } else {
                "New activity in your inbox"
            };
            let _ = app
                .notification()
                .builder()
                .title("Janosik")
                .body(body)
                .show();
        }
    }
}

pub(crate) fn start<R: Runtime>(
    app: AppHandle<R>,
    profile: Weak<Profile>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut previews = Previews::default();
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut stream: Option<crate::events::Subscription> = None;
        loop {
            tokio::select! {
                _ = tick.tick() => {
                    let Some(profile) = profile.upgrade() else { return };
                    if stream.is_none() {
                        stream = profile.writer().events().subscribe(Target::User(profile.owner_id().to_owned())).ok();
                    }
                    let _ = profile.writer().submit_inbox(inbox::Update::Due {actor: tray::owner(&profile)}).await;
                }
                delivery = async {
                    match &mut stream {
                        Some(events) => events.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if let Delivery::Json(frame) = delivery {
                        previews.receive(&app, &frame);
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests;
