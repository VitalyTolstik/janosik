use janosik_desktop::{
    db::writer::{Actor, Command},
    profile::Profile,
};
use serde_json::json;
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions};
use std::{
    future::{poll_fn, Future},
    task::Poll,
};
use tempfile::tempdir;

#[tokio::test]
async fn closing_a_profile_drains_the_last_admitted_edit_before_reopening(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempdir()?;
    let profile = Profile::open(dir.path()).await?;
    let path = profile.root().join("janosik.db");
    let mut read = SqliteConnectOptions::new()
        .filename(&path)
        .read_only(true)
        .connect()
        .await?;
    let (board_id, column): (String, String) =
        sqlx::query_as("SELECT boardId,id FROM [Column] WHERE position=0")
            .fetch_one(&mut read)
            .await?;
    drop(read);
    let mut command = Command {
        actor: Actor {
            user_id: profile.owner_id().into(),
            token_id: None,
            session_id: None,
            token_hash: None,
        },
        board_id,
        command_id: "add".into(),
        if_match: None,
        if_match_versions: Default::default(),
        action: json!({"type":"ADD_CARD","newCardId":"one","columnId":column,"title":"Before","at":1}),
    };
    profile.writer().submit(command.clone()).await?;
    command.command_id = "last".into();
    command.action =
        json!({"type":"UPDATE_CARD","cardId":"one","title":"Just typed","quiet":true,"at":2});
    {
        // The channel send happens on the first poll. Simulate the client
        // disappearing before the writer has delivered its reply.
        let mut submit = Box::pin(profile.writer().submit(command));
        assert!(poll_fn(|cx| Poll::Ready(submit.as_mut().poll(cx).is_pending())).await);
    }
    profile.close().await;
    let reopened = Profile::open(dir.path()).await?;
    let mut read = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .connect()
        .await?;
    let row: (String, i64) = sqlx::query_as(
        "SELECT title,(SELECT commandSeq FROM DesktopProfile) FROM Card WHERE id='one'",
    )
    .fetch_one(&mut read)
    .await?;
    assert_eq!(row, ("Just typed".to_string(), 2));
    drop(read);
    reopened.close().await;
    Ok(())
}
