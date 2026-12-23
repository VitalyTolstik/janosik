//! One minute per authenticated key. The initial request and its optional
//! batch top-up must refer to the same window, even across a slow body read.
use super::{Denial, Key};
use axum::{
    http::{header::RETRY_AFTER, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const MINUTE: Duration = Duration::from_secs(60);
const CEILING: u32 = 600;

#[derive(Default)]
pub(super) struct Budgets(Mutex<HashMap<String, Arc<Window>>>);

struct Window {
    start: Instant,
    used: AtomicU64,
}

#[derive(Clone)]
pub(crate) struct Budget {
    window: Arc<Window>,
    limit: u32,
}

impl Budgets {
    pub(super) fn begin(&self, key: &Key) -> Result<(Budget, bool), Denial> {
        let limit = match key.limit {
            None => CEILING,
            Some(n @ 1..=100_000) => (n as u32).min(CEILING),
            _ => return Err(Denial::Forbidden),
        };
        let window = {
            let mut usage = self.0.lock().map_err(|_| Denial::Storage)?;
            let now = Instant::now();
            let current = |w: &Window| now.duration_since(w.start) < MINUTE;
            if let Some(window) = usage.get(&key.id).filter(|w| current(w)) {
                window.clone()
            } else {
                if usage.len() >= 1024 {
                    usage.retain(|_, w| current(w));
                    if usage.len() >= 1024 {
                        return Err(Denial::Rate { limit, seconds: 1 });
                    }
                }
                let window = Arc::new(Window {
                    start: now,
                    used: AtomicU64::new(0),
                });
                usage.insert(key.id.clone(), window.clone());
                window
            }
        };
        let budget = Budget { window, limit };
        let first = budget.consume(1)?;
        Ok((budget, first))
    }
}

impl Budget {
    fn seconds(&self) -> u64 {
        MINUTE
            .as_secs()
            .saturating_sub(self.window.start.elapsed().as_secs())
            .max(1)
    }

    // Rejected calls count as well. Raising a limit never resets usage.
    pub(super) fn consume(&self, units: u64) -> Result<bool, Denial> {
        let previous = self.window.used.fetch_add(units, Ordering::Relaxed);
        if previous + units > u64::from(self.limit) {
            return Err(Denial::Rate {
                limit: self.limit,
                seconds: self.seconds(),
            });
        }
        Ok(previous == 0)
    }

    pub(super) fn report(&self, headers: &mut HeaderMap) {
        let remaining =
            u64::from(self.limit).saturating_sub(self.window.used.load(Ordering::Relaxed));
        report(headers, self.limit, remaining, self.seconds());
    }
}

fn report(headers: &mut HeaderMap, limit: u32, remaining: u64, seconds: u64) {
    let epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let reset = epoch.as_secs() + seconds;
    for name in ["x-ratelimit-limit", "ratelimit-limit"] {
        headers.insert(name, HeaderValue::from(limit));
    }
    for name in ["x-ratelimit-remaining", "ratelimit-remaining"] {
        headers.insert(name, HeaderValue::from(remaining));
    }
    headers.insert("x-ratelimit-scope", HeaderValue::from_static("token"));
    headers.insert("x-ratelimit-reset", HeaderValue::from(reset));
    headers.insert("ratelimit-reset", HeaderValue::from(seconds));
}

pub(super) fn rejected(limit: u32, seconds: u64) -> Response {
    let mut res = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({
            "message":"API token rate limit exceeded.",
            "code":"rate_limited","retryable":true,"retryAfter":seconds,
            "scope":"token","limit":limit
        })),
    )
        .into_response();
    report(res.headers_mut(), limit, 0, seconds);
    res.headers_mut()
        .insert(RETRY_AFTER, HeaderValue::from(seconds));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> Key {
        Key {
            id: "worker".into(),
            board: None,
            limit: Some(5),
        }
    }

    #[test]
    fn concurrent_joins_share_a_single_allowance() {
        let map = Budgets::default();
        let outcomes = std::thread::scope(|scope| {
            let callers = (0..16)
                .map(|_| scope.spawn(|| map.begin(&key()).map(|(_, first)| first)))
                .collect::<Vec<_>>();
            callers
                .into_iter()
                .map(|t| t.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(outcomes.iter().filter(|r| matches!(r, Ok(true))).count(), 1);
        assert_eq!(outcomes.iter().filter(|r| r.is_ok()).count(), 5);
        assert_eq!(
            outcomes
                .iter()
                .filter(|r| matches!(r, Err(Denial::Rate { limit: 5, .. })))
                .count(),
            11
        );
    }

    #[test]
    fn a_slow_batch_only_spends_its_original_window() {
        let map = Budgets::default();
        let old = Budget {
            limit: 5,
            window: Arc::new(Window {
                start: Instant::now() - MINUTE,
                used: AtomicU64::new(1),
            }),
        };
        map.0.lock().unwrap().insert(key().id, old.window.clone());
        let (current, first) = map.begin(&key()).unwrap();
        assert!(first);
        assert!(old.consume(4).is_ok());
        assert!(matches!(
            old.consume(1),
            Err(Denial::Rate { seconds: 1, .. })
        ));
        let mut headers = HeaderMap::new();
        current.report(&mut headers);
        assert_eq!(headers["x-ratelimit-remaining"], "4");
        assert!(current.consume(4).is_ok());
        assert!(map.begin(&key()).is_err());
    }
}
