use super::*;
use crate::db::writer::inbox;
use tempfile::tempdir;

#[test]
fn only_unseen_unread_background_events_can_reach_an_enabled_system_preview() {
    let mut previews = Previews::default();
    let created = |id| {
        json!({"type":"notification.created","item":{"id":id,"readAt":null,"title":"private"}})
            .to_string()
    };
    assert!(!previews.accept(&created("denied"), false, false));
    assert!(!previews.accept(&created("seen"), true, true));
    assert!(!previews.accept(&created("seen"), true, false));
    assert!(!previews.accept(&created("denied"), true, false));
    assert!(previews.accept(&created("unseen"), true, false));
    assert!(!previews.accept(&created("unseen"), true, false));
    assert!(!previews.accept(
        r#"{"type":"notification.created","item":{"id":"a","readAt":1}}"#,
        true,
        false
    ));
    assert!(!previews.accept(r#"{"type":"notification.read","id":"b"}"#, true, false));
}

#[tokio::test]
async fn reminders_share_one_persistent_inbox_event_per_live_card_and_deadline(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let mut events = profile
        .writer()
        .events()
        .subscribe(Target::User(profile.owner_id().into()))?;
    sqlx::query(
        "INSERT INTO Card(id,columnId,title,dueDate,deletedAt,archivedAt,position,updatedAt,acceptanceCriteria,definitionOfDone)
           SELECT kind,c.id,'private',(unixepoch()+lead)*1000,
                  iif(kind='deleted',1,NULL),iif(kind='archived',1,NULL),0,1,'[]','[]'
           FROM [Column] c JOIN (
             SELECT 'active' kind,0 pos,300 lead UNION ALL SELECT 'deleted',0,300
             UNION ALL SELECT 'archived',1,300 UNION ALL SELECT 'done',2,300
             UNION ALL SELECT 'later',0,90000 UNION ALL SELECT 'past',0,-2
           ) ON pos=c.position"
    ).execute(&profile.pool).await?;
    let check = || {
        profile.writer().submit_inbox(inbox::Update::Due {
            actor: tray::owner(&profile),
        })
    };
    assert_eq!(check().await?.response["updated"], 1);
    let Delivery::Json(frame) = tokio::time::timeout(Duration::from_secs(2), events.recv()).await?
    else {
        panic!("Expected an inbox event");
    };
    let event: Value = serde_json::from_str(&frame)?;
    assert_eq!(event["type"], "notification.created");
    assert_eq!(event["item"]["cardId"], "active");
    assert_eq!(event["item"]["category"], "system");
    assert_eq!(check().await?.response["updated"], 0);
    sqlx::query("UPDATE Card SET dueDate=dueDate+1000 WHERE id='active'")
        .execute(&profile.pool)
        .await?;
    assert_eq!(check().await?.response["updated"], 1);
    profile.close().await;
    let profile = Profile::open(dir.path()).await?;
    assert_eq!(
        profile
            .writer()
            .submit_inbox(inbox::Update::Due {
                actor: tray::owner(&profile)
            })
            .await?
            .response["updated"],
        0
    );
    profile.close().await;
    Ok(())
}
