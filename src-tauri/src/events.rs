//! Per-profile event fan-out. The writer never waits for a stream reader.
#[cfg(test)]
mod tests;

use crate::db::writer::WriteError;
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    io::{self, Write},
    sync::{Arc, Mutex, MutexGuard, Weak},
};
use tokio::sync::{broadcast, watch, OwnedSemaphorePermit, Semaphore};

const STREAMS: usize = 32;
const PER_BOARD: usize = 16;
const QUEUE: usize = 512;
const EVENT_BYTES: usize = 64 * 1024;
const CACHE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) enum Target {
    Board(String),
    User(String),
}

pub(crate) enum Message {
    Command(i64),
    Json(Value),
    Resync,
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum Delivery {
    Command(i64),
    Json(Arc<str>),
    Access,
    Resync,
}

// Weak<str> would retain the whole allocation until the last slow reader
// advanced. Keep only a fixed-size handle alive after cache eviction.
struct Payload {
    target: Arc<Target>,
    json: Arc<str>,
}

#[derive(Clone)]
enum Ticket {
    Command(i64),
    Json(Weak<Payload>),
    Resync,
}

#[derive(Default)]
struct Cache {
    entries: VecDeque<Arc<Payload>>,
    bytes: usize,
}

impl Cache {
    fn insert(&mut self, target: Arc<Target>, json: Arc<str>) -> Ticket {
        // Bound bookkeeping separately: many tiny events can fit in 4 MiB.
        while let Some(oldest) = self.entries.front() {
            if self.bytes + json.len() <= CACHE_BYTES
                && self.entries.len() < STREAMS * QUEUE
                && Arc::weak_count(oldest) > 0
            {
                break;
            }
            self.bytes -= oldest.json.len();
            self.entries.pop_front();
        }
        self.bytes += json.len();
        let payload = Arc::new(Payload { target, json });
        let ticket = Ticket::Json(Arc::downgrade(&payload));
        self.entries.push_back(payload);
        ticket
    }

    fn remove(&mut self, target: &Arc<Target>) {
        self.entries.retain(|payload| {
            if Arc::ptr_eq(&payload.target, target) {
                self.bytes -= payload.json.len();
                false
            } else {
                true
            }
        });
    }
}

/// Stop serialization at the wire limit, including escaping and UTF-8 bytes.
#[derive(Default)]
struct Buffer(Vec<u8>);

impl Write for Buffer {
    fn write(&mut self, chunk: &[u8]) -> io::Result<usize> {
        if chunk.len() > EVENT_BYTES - self.0.len() {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        self.0.extend_from_slice(chunk);
        Ok(chunk.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn encode(value: &Value) -> Option<Arc<str>> {
    let mut buffer = Buffer::default();
    serde_json::to_writer(&mut buffer, value).ok()?;
    String::from_utf8(buffer.0).ok().map(Arc::from)
}

struct Channel {
    sender: broadcast::Sender<Ticket>,
    subscribers: usize,
}

#[derive(Default)]
struct Registry {
    channels: HashMap<Arc<Target>, Channel>,
    cache: Cache,
}

struct Shared {
    registry: Mutex<Registry>,
    permits: Arc<Semaphore>,
    access: watch::Sender<()>,
    resync: watch::Sender<()>,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Registry> {
        self.registry.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[derive(Clone)]
pub(crate) struct Hub(Arc<Shared>);

impl Default for Hub {
    fn default() -> Self {
        Self(Arc::new(Shared {
            registry: Mutex::default(),
            permits: Arc::new(Semaphore::new(STREAMS)),
            access: watch::Sender::default(),
            resync: watch::Sender::default(),
        }))
    }
}

impl Hub {
    pub(crate) fn subscribe(&self, target: Target) -> Result<Subscription, WriteError> {
        let permit = self
            .0
            .permits
            .clone()
            .try_acquire_owned()
            .map_err(|_| WriteError::Busy)?;
        let access = self.0.access.subscribe();
        let resync = self.0.resync.subscribe();
        let target = Arc::new(target);
        let mut registry = self.0.lock();
        let channel = registry
            .channels
            .entry(target.clone())
            .or_insert_with(|| Channel {
                sender: broadcast::Sender::new(QUEUE),
                subscribers: 0,
            });
        if matches!(target.as_ref(), Target::Board(_)) && channel.subscribers >= PER_BOARD {
            return Err(WriteError::Busy);
        }
        channel.subscribers += 1;
        Ok(Subscription {
            hub: Arc::downgrade(&self.0),
            target,
            _permit: permit,
            receiver: channel.sender.subscribe(),
            access,
            resync,
            pending: None,
        })
    }

    pub(crate) fn publish(&self, target: Target, message: Message) {
        let (key, sender) = {
            let registry = self.0.lock();
            let Some((key, channel)) = registry.channels.get_key_value(&target) else {
                return;
            };
            (key.clone(), channel.sender.clone())
        };
        // Serialize once, outside the registry lock and only for live targets.
        let ticket = match message {
            Message::Command(seq) => Ticket::Command(seq),
            Message::Resync => Ticket::Resync,
            Message::Json(value) => match encode(&value) {
                None => Ticket::Resync,
                Some(json) => {
                    let mut registry = self.0.lock();
                    // A last drop followed by a new subscription to the same
                    // ID creates a different channel while we are encoding.
                    if !registry
                        .channels
                        .get(&target)
                        .is_some_and(|c| c.sender.same_channel(&sender))
                    {
                        return;
                    }
                    registry.cache.insert(key, json)
                }
            },
        };
        // Losing the last reader is harmless. Drop has released its cache.
        let _ = sender.send(ticket);
    }

    pub(crate) fn access_changed(&self) {
        self.0.access.send_replace(());
    }

    pub(crate) fn watch_access(&self) -> watch::Receiver<()> {
        self.0.access.subscribe()
    }

    pub(crate) fn resync_all(&self) {
        self.0.resync.send_replace(());
    }

    #[cfg(test)]
    pub(crate) fn count(&self) -> usize {
        STREAMS - self.0.permits.available_permits()
    }
}

pub(crate) struct Subscription {
    hub: Weak<Shared>,
    target: Arc<Target>,
    receiver: broadcast::Receiver<Ticket>,
    access: watch::Receiver<()>,
    resync: watch::Receiver<()>,
    pending: Option<Ticket>,
    _permit: OwnedSemaphorePermit,
}

impl Subscription {
    pub(crate) fn access_changed(&mut self) -> bool {
        self.access.borrow_and_update().has_changed()
    }

    pub(crate) async fn recv(&mut self) -> Delivery {
        let ticket = match self.pending.take() {
            Some(ticket) => ticket,
            None => tokio::select! {
                biased;
                status = self.access.changed() => return if status.is_ok() {
                    Delivery::Access
                } else {
                    Delivery::Resync
                },
                _ = self.resync.changed() => return Delivery::Resync,
                result = self.receiver.recv() => result.unwrap_or(Ticket::Resync),
            },
        };
        // A revocation may race the data branch after the watch was polled.
        // Keep the ticket for the next read if reauthorization succeeds.
        if self.access_changed() {
            self.pending = Some(ticket);
            return Delivery::Access;
        }
        if self.resync.borrow_and_update().has_changed() {
            return Delivery::Resync;
        }
        match ticket {
            Ticket::Command(seq) => Delivery::Command(seq),
            Ticket::Json(data) => data
                .upgrade()
                .map_or(Delivery::Resync, |p| Delivery::Json(p.json.clone())),
            Ticket::Resync => Delivery::Resync,
        }
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        let Some(hub) = self.hub.upgrade() else {
            return;
        };
        let mut registry = hub.lock();
        // Count and removal share the subscribe lock. Tokio's receiver_count
        // still includes our receiver until after this destructor returns.
        if let Some(channel) = registry.channels.get_mut(&self.target) {
            channel.subscribers -= 1;
            if channel.subscribers == 0 {
                if let Some((key, _)) = registry.channels.remove_entry(&self.target) {
                    registry.cache.remove(&key);
                }
            }
        }
    }
}
