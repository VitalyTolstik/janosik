//! The card tools accept a date or an ISO clock with an explicit zone.
//! The epic tools additionally accept integer Unix milliseconds.
use super::{invalid, Value};
use regex::Regex;
use std::sync::LazyLock;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

static CLOCK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)^([0-9]{4}-[0-9]{2}-[0-9]{2})",
        r"(?:T([01][0-9]|2[0-3]):([0-5][0-9])",
        r"(?::([0-5][0-9])(\.[0-9]+)?)?",
        r"(Z|[+-](?:[01][0-9]|2[0-3]):?[0-5][0-9]))?$"
    ))
    .expect("constant ISO clock expression")
});

fn bad_date() -> Value {
    invalid("Invalid due date. Use YYYY-MM-DD (midnight UTC) or ISO-8601 date-time with a zone, e.g. 2026-11-01T09:00:00Z.")
}

pub(super) fn parse(text: &str) -> Result<i64, Value> {
    let c = CLOCK.captures(text).ok_or_else(bad_date)?;
    let part = |index, default| c.get(index).map_or(default, |m| m.as_str());
    let zone = part(6, "Z");
    let offset = if zone.len() == 5 {
        format!("{}:{}", &zone[..3], &zone[3..])
    } else {
        zone.to_ascii_uppercase()
    };
    let iso = format!(
        "{}T{}:{}:{}{}{}",
        &c[1],
        part(2, "00"),
        part(3, "00"),
        part(4, "00"),
        part(5, ""),
        offset
    );
    let date = OffsetDateTime::parse(&iso, &Rfc3339).map_err(|_| bad_date())?;
    Ok(date.unix_timestamp_nanos().div_euclid(1_000_000) as i64)
}

pub(super) fn iso(ms: i64) -> Result<String, Value> {
    let d = OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .map_err(|_| bad_date())?;
    Ok(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        d.year(),
        u8::from(d.month()),
        d.day(),
        d.hour(),
        d.minute(),
        d.second(),
        d.millisecond()
    ))
}
