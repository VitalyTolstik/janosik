use super::*;
use crate::api::create_tests::{add, with};

const WAIT: Duration = Duration::from_secs(3);

async fn enqueued(site: &Site, pending: impl std::future::Future<Output = Response>) -> Test {
    // Wait for the real HTTP handler to reach the FIFO, without assuming
    // how many SQLite reads or task switches the tool requires.
    let writer = site.profile.writer();
    tokio::select! {
        res = pending => panic!("write finished before enqueue: {}", res.status()),
        queued = timeout(WAIT, async {
            while writer.queued() == 0 {
                tokio::task::yield_now().await;
            }
        }) => queued?,
    }
    assert_eq!(writer.queued(), 1);
    Ok(())
}

async fn assert_saved(site: &Site, count: i64) -> Test {
    // A second snapshot barrier runs only after every earlier job has settled.
    let drained = timeout(WAIT, site.profile.writer().pause()).await??;
    let state: (i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT commandSeq,lastNumber,(SELECT count(*) FROM Command),
                (SELECT count(*) FROM CommandKey),(SELECT count(*) FROM Card)
         FROM DesktopProfile, BoardCardKeyNamespace WHERE boardId=?",
    )
    .bind(&site.board)
    .fetch_one(&site.profile.pool)
    .await?;
    assert_eq!(state, (count, count, count, count, count));
    drop(drained);
    Ok(())
}

#[tokio::test]
async fn cancelled_and_terminated_calls_leave_no_queued_writes() -> Test {
    let dir = tempdir()?;
    let site = Site::new(dir.path()).await;
    sqlx::query("UPDATE ApiToken SET scopePreset='worker' WHERE id='token'")
        .execute(&site.profile.pool)
        .await?;
    let rest = add(&site, 0, "rest").await;
    let create = json!({"jsonrpc":"2.0","id":9,"method":"tools/call","params":{
        "name":"janosik_create_card","arguments":{"boardId":site.board,
        "columnId":rest["action"]["columnId"],"commandId":"queued-card","title":"Queued"}
    }});
    let writer = site.profile.writer();
    enum Stop {
        Cancel,
        CancelAfterDequeue,
        Delete,
        Disconnect,
    }
    for stop in [
        Stop::Cancel,
        Stop::CancelAfterDequeue,
        Stop::Delete,
        Stop::Disconnect,
    ] {
        let sid = ready(&site).await;
        let mut barrier = Some(writer.pause().await?);
        let mut pending = Box::pin(site.send(post(&site, Some(&sid), create.clone())));
        enqueued(&site, &mut pending).await?;
        match stop {
            Stop::Cancel | Stop::CancelAfterDequeue => {
                // Force the worker past the first cancellation check but hold
                // BEGIN IMMEDIATE until the caller has dropped its receiver.
                let lock = if matches!(stop, Stop::CancelAfterDequeue) {
                    let lock = site.profile.pool.begin_with("BEGIN IMMEDIATE").await?;
                    drop(barrier.take());
                    timeout(WAIT, async {
                        while writer.queued() != 0 {
                            tokio::task::yield_now().await;
                        }
                    })
                    .await?;
                    Some(lock)
                } else {
                    None
                };
                let cancel = json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":9}});
                assert_eq!(
                    site.send(post(&site, Some(&sid), cancel)).await.status(),
                    202
                );
                assert_eq!(timeout(WAIT, pending).await?.status(), 202);
                if let Some(lock) = lock {
                    lock.rollback().await?;
                }
            }
            Stop::Delete => {
                let req = request(site.agent(), Method::DELETE, Some(&sid));
                assert_eq!(site.send(req).await.status(), 204);
                assert_eq!(timeout(WAIT, pending).await?.status(), 404);
            }
            Stop::Disconnect => drop(pending),
        }
        drop(barrier);
        assert_saved(&site, i64::from(matches!(stop, Stop::Disconnect))).await?;
        if matches!(stop, Stop::Disconnect) {
            // A plain disconnect leaves the tool running. Wait for its ID to
            // be released before tearing down the profile.
            timeout(WAIT, async {
                let probe = json!({"jsonrpc":"2.0","id":9,"method":"ping"});
                loop {
                    let res = site.send(post(&site, Some(&sid), probe.clone())).await;
                    if res.status() == 200 {
                        break;
                    }
                    assert_eq!(res.status(), 409);
                }
            })
            .await?;
        }
    }

    // An ordinary REST caller retains the original commit-on-disconnect rule.
    let barrier = writer.pause().await?;
    let mut pending = Box::pin(site.send(with(site.agent(), &rest)));
    enqueued(&site, &mut pending).await?;
    drop(pending);
    drop(barrier);
    assert_saved(&site, 2).await?;
    site.close().await;
    Ok(())
}
