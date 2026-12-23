use super::*;
use serde_json::json;
use tokio::{
    sync::Barrier,
    task::JoinSet,
    time::{timeout, Duration},
};

fn board() -> Target {
    Target::Board("same-id".into())
}

fn user() -> Target {
    Target::User("same-id".into())
}

async fn next(subscription: &mut Subscription) -> Delivery {
    timeout(Duration::from_secs(2), subscription.recv())
        .await
        .expect("reader was not woken")
}

fn assert_empty(hub: &Hub) {
    assert_eq!(hub.count(), 0);
    let registry = hub.0.lock();
    assert!(registry.channels.is_empty());
    assert_eq!(registry.cache.bytes, 0);
    assert!(registry.cache.entries.is_empty());
}

#[test]
fn global_and_board_limits_are_shared_by_clones_and_returned_on_drop() {
    let hub = Hub::default();
    let clone = hub.clone();
    let mut boards: Vec<_> = (0..PER_BOARD)
        .map(|_| hub.subscribe(board()).unwrap())
        .collect();
    assert!(matches!(clone.subscribe(board()), Err(WriteError::Busy)));
    let mut users: Vec<_> = (PER_BOARD..STREAMS)
        .map(|_| clone.subscribe(user()).unwrap())
        .collect();
    assert_eq!(hub.count(), STREAMS);
    let other = Target::Board("other".into());
    assert!(matches!(
        hub.subscribe(other.clone()),
        Err(WriteError::Busy)
    ));
    assert_eq!(hub.0.lock().channels.len(), 2);
    boards.pop();
    let replacement = clone.subscribe(other).unwrap();
    assert_eq!(hub.count(), STREAMS);
    drop((boards, replacement));
    for _ in users.len()..STREAMS {
        users.push(hub.subscribe(user()).unwrap());
    }
    assert!(matches!(hub.subscribe(user()), Err(WriteError::Busy)));
    drop(users);
    assert_empty(&hub);
}

#[tokio::test]
async fn target_isolation_and_order_share_one_compact_payload() {
    let hub = Hub::default();
    let other = Target::Board("other".into());
    let mut first = hub.subscribe(board()).unwrap();
    let mut second = hub.subscribe(board()).unwrap();
    let mut personal = hub.subscribe(user()).unwrap();
    let mut unrelated = hub.subscribe(other.clone()).unwrap();
    let activity = json!({"type":"activity","id":"💡\n42","boardId":"same-id"});
    let notification = json!({"type":"notification.read","id":"n","unreadCount":0});
    hub.publish(board(), Message::Command(10));
    hub.publish(board(), Message::Json(activity.clone()));
    hub.publish(user(), Message::Json(notification.clone()));
    hub.publish(board(), Message::Command(17));
    hub.publish(other, Message::Resync);
    assert_eq!(next(&mut first).await, Delivery::Command(10));
    assert_eq!(next(&mut second).await, Delivery::Command(10));
    let Delivery::Json(a) = next(&mut first).await else {
        panic!("missing activity")
    };
    let Delivery::Json(b) = next(&mut second).await else {
        panic!("missing activity")
    };
    assert!(Arc::ptr_eq(&a, &b));
    assert_eq!(a.as_ref(), activity.to_string());
    assert_eq!(
        next(&mut personal).await,
        Delivery::Json(notification.to_string().into())
    );
    assert_eq!(next(&mut unrelated).await, Delivery::Resync);
    drop(first);
    assert_eq!(next(&mut second).await, Delivery::Command(17));
    drop((second, personal, unrelated));
    assert_empty(&hub);
}

#[tokio::test]
async fn event_ceiling_counts_encoded_bytes_and_no_subscriber_creates_no_cache() {
    let hub = Hub::default();
    let exact = Value::String("x".repeat(EVENT_BYTES - 2));
    hub.publish(user(), Message::Json(exact.clone()));
    hub.publish(board(), Message::Command(7));
    assert_empty(&hub);
    let mut reader = hub.subscribe(user()).unwrap();
    hub.publish(user(), Message::Json(exact));
    assert_eq!(hub.0.lock().cache.bytes, EVENT_BYTES);
    let Delivery::Json(data) = next(&mut reader).await else {
        panic!("lost boundary payload")
    };
    assert_eq!(data.len(), EVENT_BYTES);
    for oversized in [
        "x".repeat(EVENT_BYTES - 1),
        "\n".repeat(EVENT_BYTES / 2),
        "💡".repeat(EVENT_BYTES / 4),
    ] {
        hub.publish(user(), Message::Json(Value::String(oversized)));
        assert_eq!(next(&mut reader).await, Delivery::Resync);
    }
    drop(reader);
    assert_empty(&hub);
}

#[tokio::test]
async fn cache_pressure_crosses_targets_and_queue_handles_do_not_pin_payload_bytes() {
    let hub = Hub::default();
    let mut slow = hub.subscribe(board()).unwrap();
    let mut busy = hub.subscribe(user()).unwrap();
    let payload = Value::String("x".repeat(EVENT_BYTES - 2));
    hub.publish(board(), Message::Json(payload.clone()));
    let held = hub.0.lock().cache.entries[0].json.clone();
    assert_eq!(Arc::strong_count(&held), 2);
    for _ in 0..CACHE_BYTES / EVENT_BYTES {
        hub.publish(user(), Message::Json(payload.clone()));
    }
    assert_eq!(hub.0.lock().cache.bytes, CACHE_BYTES);
    assert_eq!(Arc::strong_count(&held), 1);
    assert_eq!(next(&mut slow).await, Delivery::Resync);
    assert!(matches!(next(&mut busy).await, Delivery::Json(_)));
    drop(busy);
    assert_eq!(hub.0.lock().cache.bytes, 0);
    assert_eq!(hub.count(), 1);
    drop(slow);
    assert_empty(&hub);
}

#[tokio::test]
async fn tiny_frames_bound_metadata_even_behind_an_unread_ticket() {
    let hub = Hub::default();
    let mut slow = hub.subscribe(board()).unwrap();
    let mut busy = hub.subscribe(user()).unwrap();
    hub.publish(board(), Message::Json(Value::Null));
    for _ in 0..STREAMS * QUEUE {
        hub.publish(user(), Message::Json(Value::Null));
    }
    assert!(hub.0.lock().cache.entries.len() <= STREAMS * QUEUE);
    assert_eq!(next(&mut slow).await, Delivery::Resync);
    assert_eq!(next(&mut busy).await, Delivery::Resync);
    drop((busy, slow));
    assert_empty(&hub);
}

#[tokio::test]
async fn a_lagging_reader_never_blocks_a_fast_reader_or_hides_access_changes() {
    let hub = Hub::default();
    let mut fast = hub.subscribe(board()).unwrap();
    let mut slow = hub.subscribe(board()).unwrap();
    for seq in 1..=QUEUE as i64 + 1 {
        hub.publish(board(), Message::Command(seq));
        assert_eq!(next(&mut fast).await, Delivery::Command(seq));
    }
    hub.access_changed();
    assert_eq!(next(&mut slow).await, Delivery::Access);
    assert_eq!(next(&mut slow).await, Delivery::Resync);
    assert!(fast.access_changed());
    assert!(!fast.access_changed());
    assert_eq!(hub.0.lock().cache.bytes, 0);
}

#[tokio::test]
async fn watch_signals_wake_idle_readers_and_take_priority_over_backlogs() {
    let hub = Hub::default();
    let mut a = hub.subscribe(board()).unwrap();
    let mut b = hub.subscribe(user()).unwrap();
    let wake = async {
        tokio::task::yield_now().await;
        hub.access_changed();
    };
    let (left, right, ()) = tokio::join!(next(&mut a), next(&mut b), wake);
    assert_eq!((left, right), (Delivery::Access, Delivery::Access));
    hub.publish(board(), Message::Command(42));
    hub.access_changed();
    hub.access_changed();
    assert_eq!(next(&mut a).await, Delivery::Access);
    assert_eq!(next(&mut a).await, Delivery::Command(42));
    assert!(b.access_changed());
    assert!(!b.access_changed());
    hub.publish(board(), Message::Command(43));
    hub.publish(
        user(),
        Message::Json(json!({"type":"notification.read_all"})),
    );
    hub.resync_all();
    let mut fresh = hub.subscribe(board()).unwrap();
    hub.publish(board(), Message::Command(44));
    assert_eq!(next(&mut a).await, Delivery::Resync);
    assert_eq!(next(&mut b).await, Delivery::Resync);
    assert_eq!(next(&mut fresh).await, Delivery::Command(44));
    drop(hub);
    assert_eq!(next(&mut fresh).await, Delivery::Resync);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_disconnects_and_replacements_keep_the_live_channel_registered() {
    let hub = Hub::default();
    let barrier = Arc::new(Barrier::new(8));
    let mut readers = JoinSet::new();
    for index in 0..8 {
        let hub = hub.clone();
        let barrier = barrier.clone();
        readers.spawn(async move {
            let mut reader = hub.subscribe(board()).unwrap();
            for seq in 1..=64 {
                barrier.wait().await;
                drop(reader);
                reader = hub.subscribe(board()).unwrap();
                barrier.wait().await;
                if index == 0 {
                    hub.publish(board(), Message::Command(seq));
                }
                assert_eq!(next(&mut reader).await, Delivery::Command(seq));
            }
            barrier.wait().await;
        });
    }
    timeout(Duration::from_secs(15), async {
        while let Some(join) = readers.join_next().await {
            join.unwrap();
        }
    })
    .await
    .expect("racing readers did not finish");
    assert_empty(&hub);
}
