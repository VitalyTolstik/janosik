use super::{Value, WriteError};
use serde::Deserialize;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const MAX_DATE: i64 = 8_640_000_000_000_000;

#[derive(Debug, PartialEq)]
pub(super) enum Cursor {
    Command(i64, i64),
    Activity(i64, String),
}

fn digits(raw: &str) -> Option<i64> {
    raw.bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| raw.parse().ok())
        .flatten()
}

impl Cursor {
    fn parse(raw: &str) -> Option<Self> {
        let mut parts = raw.splitn(3, ':');
        let at = digits(parts.next()?).filter(|at| *at <= MAX_DATE)?;
        let source = parts.next()?;
        let key = parts.next()?;
        match source {
            "c" if key.len() <= 19 => Some(Self::Command(at, digits(key)?)),
            "a" if !key.is_empty()
                && key.encode_utf16().count() <= 128
                && !key.chars().any(char::is_control) =>
            {
                Some(Self::Activity(at, key.into()))
            }
            _ => None,
        }
    }

    pub(super) fn encode(row: &Value) -> Result<String, WriteError> {
        let at = row["at"].as_i64().ok_or(WriteError::Corrupt)?;
        match row["source"].as_str() {
            Some("command") => Ok(format!(
                "{at}:c:{}",
                row["seq"].as_i64().ok_or(WriteError::Corrupt)?
            )),
            Some("activity") => Ok(format!(
                "{at}:a:{}",
                row["id"].as_str().ok_or(WriteError::Corrupt)?
            )),
            _ => Err(WriteError::Corrupt),
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::api::reads) struct Params {
    limit: Option<String>,
    cursor: Option<String>,
    actor_type: Option<String>,
    api_token_id: Option<String>,
    agent_session_id: Option<String>,
    run_id: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    from: Option<String>,
    to: Option<String>,
}

#[derive(Default)]
pub(super) struct Filters {
    pub(super) actor_type: Option<String>,
    pub(super) api_token_id: Option<String>,
    pub(super) agent_session_id: Option<String>,
    pub(super) run_id: Option<String>,
    pub(super) kind: Option<String>,
    pub(super) from: Option<i64>,
    pub(super) to: Option<i64>,
}

pub(super) struct Page {
    pub(super) filters: Filters,
    pub(super) cursor: Option<Cursor>,
    pub(super) limit: usize,
}

fn present(value: Option<String>) -> Option<String> {
    value.filter(|s| !s.is_empty())
}

fn timestamp(raw: &str) -> Option<i64> {
    if let Ok(ms) = raw.parse::<i64>() {
        return (-MAX_DATE..=MAX_DATE).contains(&ms).then_some(ms);
    }
    // A date-only ISO filter has the UTC midnight semantics of the API.
    let iso;
    let input = if raw.len() == 10 {
        iso = format!("{raw}T00:00:00Z");
        &iso
    } else {
        raw
    };
    let date = OffsetDateTime::parse(input, &Rfc3339).ok()?;
    Some(date.unix_timestamp_nanos().div_euclid(1_000_000) as i64)
}

impl Params {
    pub(super) fn parse(self) -> Option<Page> {
        let limit = match present(self.limit) {
            None => 50,
            Some(n) => digits(&n).filter(|n| (1..=100).contains(n))? as usize,
        };
        let cursor = match present(self.cursor) {
            Some(s) => Some(Cursor::parse(&s)?),
            None => None,
        };
        let bound = |v| match present(v) {
            None => Some(None),
            Some(s) => timestamp(&s).map(Some),
        };
        let filters = Filters {
            actor_type: present(self.actor_type),
            api_token_id: present(self.api_token_id),
            agent_session_id: present(self.agent_session_id),
            run_id: present(self.run_id),
            kind: present(self.kind),
            from: bound(self.from)?,
            to: bound(self.to)?,
        };
        Some(Page {
            limit,
            cursor,
            filters,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cursor_keys_do_not_wrap_or_truncate() {
        assert_eq!(
            Cursor::parse("8:a:x:7"),
            Some(Cursor::Activity(8, "x:7".into()))
        );
        assert_eq!(
            Cursor::parse("0:c:9223372036854775807"),
            Some(Cursor::Command(0, i64::MAX))
        );
        for s in [
            "1:c:9223372036854775808",
            "1:q:a",
            "1:c:",
            "0:a:",
            "1:c:+1",
            "-1:c:9",
            "8640000000000001:c:1",
            "1:a:\n",
        ] {
            assert!(Cursor::parse(s).is_none());
        }
    }

    #[test]
    fn filter_dates_accept_utc_offsets_and_milliseconds() {
        assert_eq!(timestamp("1970-01-01"), Some(0));
        assert_eq!(timestamp("1969-12-31T23:59:59.999Z"), Some(-1));
        assert_eq!(timestamp("1970-01-01T01:00:00.004+01:00"), Some(4));
        assert_eq!(timestamp("10"), Some(10));
        for raw in ["2026-02-29", "8640000000000001", "not a date"] {
            assert_eq!(timestamp(raw), None);
        }
    }
}
