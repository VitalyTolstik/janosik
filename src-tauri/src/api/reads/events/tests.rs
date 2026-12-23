use super::*;
use crate::{
    api::{
        access_tests::{value, Site},
        create_tests::{add, with},
        reads::tests::get,
    },
    events::{Message, Target},
};
use axum::{
    body::{Body, BodyDataStream},
    http::{header::*, Method, Request},
};
use futures_util::TryStreamExt;
use serde_json::{json, Value};
use std::time::Duration;
use tempfile::tempdir;
use tokio::time::timeout;

mod delivery;
mod limits;
type Test = Result<(), Box<dyn std::error::Error>>;

#[tokio::test]
async fn webview_flushes_once_after_a_burst_and_never_while_idle() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    let browser = || {
        let mut req = site.owner();
        req.headers_mut()
            .insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
        req
    };
    let mut board = stream(
        site.send(events(&site, browser(), "?since=0&client=tab&presence=0"))
            .await,
    );
    let mut user = stream(site.send(get(browser(), "users/me/events")).await);
    let mut agent = site.agent();
    agent
        .headers_mut()
        .insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
    let mut pat = stream(site.send(events(&site, agent, "?since=0")).await);
    for i in 0..2 {
        send(&site, with(site.owner(), &rename(i)), 200).await;
        site.profile.writer().events().publish(
            Target::User(site.profile.owner_id().to_owned()),
            Message::Json(json!({"type":"notification","i":i})),
        );
    }
    for i in 0..2 {
        assert_eq!(frame(&mut board).await["seq"], i + 1);
        assert_eq!(frame(&mut pat).await["seq"], i + 1);
        assert_eq!(frame(&mut user).await["i"], i);
    }
    for reader in [&mut board, &mut user] {
        let comment = timeout(Duration::from_secs(2), reader.try_next())
            .await??
            .unwrap();
        assert!(comment.starts_with(b":") && comment.ends_with(b"\n\n"));
    }
    let idle = async {
        tokio::select! {
            _ = board.try_next() => panic!("repeat flush"),
            _ = user.try_next() => panic!("repeat personal flush"),
            _ = pat.try_next() => panic!("unexpected agent flush"),
        }
    };
    assert!(timeout(Duration::from_millis(220), idle).await.is_err());
    drop((board, user, pat));
    site.close().await;
    Ok(())
}

fn events(site: &Site, req: Request<Body>, suffix: &str) -> Request<Body> {
    get(req, &format!("boards/{}/events{suffix}", site.board))
}

fn delta_request(site: &Site, req: Request<Body>, suffix: &str) -> Request<Body> {
    get(req, &format!("boards/{}/commands{suffix}", site.board))
}

fn stream(res: Response) -> BodyDataStream {
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()[CONTENT_TYPE], "text/event-stream");
    assert!(res.headers()[CACHE_CONTROL]
        .to_str()
        .unwrap()
        .contains("no-cache"));
    res.into_body().into_data_stream()
}

async fn frame(reader: &mut BodyDataStream) -> Value {
    let bytes = timeout(Duration::from_secs(3), reader.try_next())
        .await
        .expect("event timed out")
        .unwrap()
        .expect("early close");
    let text = std::str::from_utf8(&bytes).unwrap();
    let data = text
        .strip_prefix("data:")
        .unwrap()
        .strip_suffix("\n\n")
        .unwrap();
    assert!(!data.contains(['\n', '\r']));
    serde_json::from_str(data).unwrap()
}

async fn closed(reader: &mut BodyDataStream) {
    assert!(timeout(Duration::from_secs(3), reader.try_next())
        .await
        .unwrap()
        .unwrap()
        .is_none());
}

fn rename(id: usize) -> Value {
    json!({"commandId":format!("rename-{id}"),"action":{"type":"RENAME_BOARD","title":format!("Board {id}"),"at":id+1}})
}

async fn send(site: &Site, request: Request<Body>, code: u16) -> Value {
    let res = site.send(request).await;
    assert_eq!(res.status(), code);
    value(res).await
}

async fn other_board(s: &Site) -> Test {
    sqlx::query("INSERT INTO Board(id,title,updatedAt) VALUES('outside','Other',2)")
        .execute(&s.profile.pool)
        .await?;
    Ok(())
}

#[tokio::test]
async fn omitted_since_replays_the_board_only_and_reconnect_resumes_at_the_confirmed_seq() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    other_board(&s).await?;
    send(&s, with(s.owner(), &rename(1)), 200).await;
    let mut other = with(s.owner(), &rename(2));
    *other.uri_mut() = "/api/v1/boards/outside/commands".parse()?;
    send(&s, other, 200).await;
    let card = add(&s, 0, "c").await;
    send(&s, with(s.owner(), &card), 200).await;
    let res = s
        .send(events(&s, s.owner(), "?client=tab&presence=1"))
        .await;
    assert_eq!(res.headers()["x-board-seq"], "3");
    assert_eq!(res.headers()["x-janosik-aggregate-revision"], "2");
    let cors = res.headers()[ACCESS_CONTROL_EXPOSE_HEADERS].to_str()?;
    for name in [
        "X-Board-Seq",
        "X-Janosik-Aggregate-Revision",
        "X-Delta-Resync",
        "X-Request-Id",
        "X-Attachment-Count",
    ] {
        assert!(cors.contains(name));
    }
    let mut reader = stream(res);
    let list = send(&s, delta_request(&s, s.agent(), "?since="), 200).await;
    assert_eq!(list.as_array().unwrap().len(), 2);
    for (i, seq) in [1, 3].into_iter().enumerate() {
        let mut event = frame(&mut reader).await;
        assert_eq!(event["type"], "command");
        assert_eq!(event["seq"], seq);
        assert!(event["actorId"] == s.profile.owner_id());
        if seq == 3 {
            assert_eq!(event["issueKeys"]["c"], "JAN-001");
        }
        event.as_object_mut().unwrap().remove("type");
        let mut rest = list[i].clone();
        rest.as_object_mut().unwrap().remove("detail");
        assert_eq!(event, rest);
    }
    drop(reader);
    assert_eq!(s.profile.writer().events().count(), 0);
    send(&s, with(s.owner(), &rename(4)), 200).await;
    let mut resumed = stream(s.send(events(&s, s.agent(), "?since=3")).await);
    assert_eq!(frame(&mut resumed).await["commandId"], "rename-4");
    send(&s, with(s.owner(), &rename(4)), 200).await;
    send(&s, with(s.owner(), &rename(5)), 200).await;
    assert_eq!(frame(&mut resumed).await["seq"], 5);
    drop(resumed);
    assert_eq!(s.profile.writer().events().count(), 0);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn invalid_since_never_reserves_a_slot_and_a_foreign_or_missing_anchor_forces_resync() -> Test
{
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    for raw in [
        "-1",
        "1.5",
        "nan",
        "NaN",
        "1&since=2",
        "9007199254740992",
        "9e50",
        "x",
        "%00",
    ] {
        let suffix = format!("?since={raw}");
        for req in [
            events(&s, s.owner(), &suffix),
            delta_request(&s, s.owner(), &suffix),
        ] {
            assert_eq!(s.send(req).await.status(), 400);
        }
    }
    other_board(&s).await?;
    let mut other = with(s.owner(), &rename(1));
    *other.uri_mut() = "/api/v1/boards/outside/commands".parse()?;
    send(&s, other, 200).await;
    send(&s, with(s.owner(), &rename(2)), 200).await;
    for suffix in ["?since=1", "?since=3", "?since=9007199254740991"] {
        let rest = s.send(delta_request(&s, s.owner(), suffix)).await;
        assert_eq!(rest.headers()["x-delta-resync"], "1");
        assert_eq!(rest.headers()["x-board-seq"], "2");
        assert_eq!(value(rest).await, json!([]));
        let mut feed = stream(s.send(events(&s, s.owner(), suffix)).await);
        assert_eq!(frame(&mut feed).await, json!({"type":"resync"}));
        closed(&mut feed).await;
    }
    for path in [
        "boards/outside/events",
        "boards/outside/commands",
        "users/me/events",
    ] {
        assert_eq!(s.send(get(s.agent(), path)).await.status(), 403);
    }
    let rest = s.send(delta_request(&s, s.owner(), "?since=2")).await;
    assert!(!rest.headers().contains_key("x-delta-resync"));
    assert_eq!(value(rest).await, json!([]));
    assert_eq!(s.profile.writer().events().count(), 0);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn subscription_and_commit_can_race_without_a_hole_or_a_duplicate() -> Test {
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    for seq in 1..=8 {
        let since = (seq - 1) * 2;
        let req = events(&s, s.owner(), &format!("?since={since}"));
        let append = with(s.owner(), &rename(since + 1));
        let (res, _) = tokio::join!(s.send(req), send(&s, append, 200));
        let mut feed = stream(res);
        send(&s, with(s.owner(), &rename(since + 2)), 200).await;
        assert_eq!(frame(&mut feed).await["seq"], since + 1);
        assert_eq!(frame(&mut feed).await["seq"], since + 2);
    }
    assert_eq!(s.profile.writer().events().count(), 0);
    s.close().await;
    Ok(())
}

#[tokio::test]
async fn archive_stamp_tracks_only_committed_archive_or_indirect_changes() -> Test {
    async fn stamp(s: &Site) -> String {
        let path = format!("boards/{}/summary?limit=1", s.board);
        let page = send(s, get(s.owner(), &path), 200).await;
        page["archiveRevision"].as_str().unwrap().to_owned()
    }
    let dir = tempdir()?;
    let s = Site::new(dir.path()).await;
    let initial = stamp(&s).await;
    send(&s, with(s.owner(), &add(&s, 0, "old").await), 200).await;
    assert_eq!(initial, stamp(&s).await);
    send(
        &s,
        with(
            s.owner(),
            &json!({"commandId":"shelve","action":{
         "type":"ARCHIVE_CARD","cardId":"old","at":4}}),
        ),
        200,
    )
    .await;
    let archived = stamp(&s).await;
    assert_ne!(initial, archived);
    send(&s, with(s.owner(), &add(&s, 0, "live").await), 200).await;
    send(&s, with(s.owner(), &rename(5)), 200).await;
    assert_eq!(archived, stamp(&s).await);

    let media = "UPDATE Card SET attachmentCount=attachmentCount+1 WHERE id='old'";
    let mut tx = s.profile.pool.begin().await?;
    sqlx::query(media).execute(&mut *tx).await?;
    tx.rollback().await?;
    assert_eq!(archived, stamp(&s).await);
    sqlx::query(media).execute(&s.profile.pool).await?;
    let fresh = stamp(&s).await;
    assert_ne!(archived, fresh);
    // Deleting another card can remove a reverse link on an archived card.
    send(
        &s,
        with(
            s.owner(),
            &json!({"commandId":"gone","action":{
        "type":"DELETE_CARD","cardId":"live","at":6}}),
        ),
        200,
    )
    .await;
    assert_ne!(fresh, stamp(&s).await);
    s.close().await;
    Ok(())
}
