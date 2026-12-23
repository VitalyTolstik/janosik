//! Bound retained data across all connections. Serialized bytes keep the
//! budget precise and let us release the lock before decoding a large plan.
use super::*;
use std::{
    collections::VecDeque,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

const LIMIT: usize = 32 * 1024 * 1024;
const MAX_ENTRIES: usize = 128;
const TTL: Duration = Duration::from_secs(10 * 60);

struct Entry {
    id: String,
    board: String,
    owner: Weak<Connection>,
    expires: Instant,
    preview: Arc<[u8]>,
    run_id: Option<String>,
}

static ENTRIES: Mutex<VecDeque<Entry>> = Mutex::new(VecDeque::new());

fn cache() -> std::sync::MutexGuard<'static, VecDeque<Entry>> {
    let mut entries = ENTRIES.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    entries.retain(|entry| entry.expires > now && entry.owner.strong_count() > 0);
    entries
}

impl Drop for Connection {
    fn drop(&mut self) {
        // The last HTTP session reference has gone away. Remove its documents
        // now instead of waiting for another plan to be stored.
        drop(cache());
    }
}

fn uuid() -> Result<String, Value> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes)
        .map_err(|_| error("internal_error", "Cannot allocate a preview id."))?;
    bytes[6] = 0x40 | (bytes[6] & 15);
    bytes[8] = 0x80 | (bytes[8] & 63);
    let id = hex::encode(bytes);
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &id[..8],
        &id[8..12],
        &id[12..16],
        &id[16..20],
        &id[20..]
    ))
}

pub(super) fn put(
    owner: &Arc<Connection>,
    board: &str,
    data: &Value,
    run: Option<&str>,
) -> Result<String, Value> {
    let id = uuid()?;
    let preview: Arc<[u8]> = serde_json::to_vec(data)
        .map_err(|_| invalid("Invalid plan."))?
        .into();
    if preview.len() > LIMIT {
        return Err(error(
            "payload_too_large",
            "Preview exceeds retention capacity. Split the plan.",
        ));
    }
    let mut entries = cache();
    let mut size = entries.iter().map(|item| item.preview.len()).sum::<usize>() + preview.len();
    while size > LIMIT || entries.len() >= MAX_ENTRIES {
        let Some(old) = entries.pop_front() else {
            break;
        };
        size -= old.preview.len();
    }
    entries.push_back(Entry {
        id: id.clone(),
        board: board.to_owned(),
        owner: Arc::downgrade(owner),
        expires: Instant::now() + TTL,
        preview,
        run_id: run.map(str::to_owned),
    });
    Ok(id)
}

pub(super) fn find(
    owner: &Arc<Connection>,
    board: &str,
    preview_id: &str,
) -> Result<(Value, Option<String>), Value> {
    let (bytes,run_id) = cache().iter()
        .find(|e| e.id == preview_id && e.board == board && e.owner.ptr_eq(&Arc::downgrade(owner)))
        .map(|e| (e.preview.clone(), e.run_id.clone()))
        .ok_or_else(|| error("preview_unavailable", "This preview is unavailable in this connection for this board. Run janosik_plan_changes again."))?;
    let preview = serde_json::from_slice(&bytes).map_err(|_| invalid("Invalid retained plan."))?;
    Ok((preview, run_id))
}
