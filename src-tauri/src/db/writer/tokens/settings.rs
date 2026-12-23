use super::{SqliteConnection, Token, Value, WriteError};
use crate::db::writer::trim;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const DAY: i64 = 86_400_000;

fn text<'a>(value: &'a Value, field: &'static str, max: usize) -> Result<&'a str, WriteError> {
    value
        .as_str()
        .filter(|s| s.chars().count() <= max && !s.contains('\0'))
        .map(trim)
        .filter(|s| !s.is_empty())
        .ok_or(WriteError::InvalidField(field))
}

pub(super) fn reason(value: Option<String>) -> Result<Option<String>, WriteError> {
    let Some(value) = value else { return Ok(None) };
    if value.chars().count() > 500 || value.contains('\0') {
        return Err(WriteError::InvalidField("reason"));
    }
    let note = trim(&value);
    Ok((!note.is_empty()).then(|| note.to_owned()))
}

fn expiration(value: Option<&Value>, now: i64) -> Result<Option<i64>, WriteError> {
    let Some(value) = value else {
        return Ok(Some(now + 90 * DAY));
    };
    if value.is_null() {
        return Ok(None);
    }
    let bad = || WriteError::InvalidField("expiresAt");
    let iso = value.as_str().ok_or_else(bad)?;
    // The date-time contract requires an explicit zone. Do not normalize
    // leap seconds to a different instant when converting to Unix time.
    if iso.get(17..19) == Some("60") {
        return Err(bad());
    }
    let date = OffsetDateTime::parse(iso, &Rfc3339).map_err(|_| bad())?;
    let millis = date.unix_timestamp_nanos().div_euclid(1_000_000) as i64;
    if millis <= now || millis > now + 3650 * DAY {
        return Err(bad());
    }
    Ok(Some(millis))
}

impl Token {
    pub(super) fn new(body: &Value, now: i64) -> Result<Self, WriteError> {
        let mut token = Self {
            scope_preset: "worker".into(),
            expires_at: expiration(body.get("expiresAt"), now)?,
            ..Self::default()
        };
        token.configure(body, true)?;
        Ok(token)
    }

    pub(super) fn configure(&mut self, body: &Value, creating: bool) -> Result<(), WriteError> {
        use WriteError::InvalidField;
        for (field, value) in body.as_object().ok_or(InvalidField("body"))? {
            match field.as_str() {
                "name" => self.name = text(value, "name", 50)?.to_owned(),
                "boardId" if value.is_null() => self.board_id = None,
                "boardId" => self.board_id = Some(text(value, "boardId", 128)?.to_owned()),
                "readOnly" => self.read_only = value.as_bool().ok_or(InvalidField("readOnly"))?,
                "trustedCi" => {
                    self.trusted_ci = value.as_bool().ok_or(InvalidField("trustedCi"))?
                }
                "scopePreset" => {
                    let preset = value.as_str().ok_or(InvalidField("scopePreset"))?;
                    if !matches!(preset, "observer" | "worker" | "reviewer" | "admin") {
                        return Err(InvalidField("scopePreset"));
                    }
                    self.scope_preset = preset.to_owned();
                }
                "rateLimitPerMinute" if value.is_null() => self.rate_limit_per_minute = None,
                "rateLimitPerMinute" => {
                    let rate = value
                        .as_i64()
                        .filter(|n| (1..=100_000).contains(n))
                        .ok_or(InvalidField("rateLimitPerMinute"))?;
                    self.rate_limit_per_minute = Some(rate);
                }
                "expiresAt" if creating => {}
                "journalRead" if !creating && value == false => {}
                "journalRead" => return Err(InvalidField("journalRead")),
                _ => return Err(InvalidField("body")),
            }
        }
        if self.name.is_empty() {
            return Err(InvalidField("name"));
        }
        if self.trusted_ci && (self.read_only || self.scope_preset == "observer") {
            return Err(InvalidField("trustedCi"));
        }
        Ok(())
    }

    pub(super) async fn check_board(&self, db: &mut SqliteConnection) -> Result<(), WriteError> {
        if let Some(id) = &self.board_id {
            let present: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM Board WHERE id=? AND deletedAt IS NULL)",
            )
            .bind(id)
            .fetch_one(db)
            .await?;
            if !present {
                return Err(WriteError::InvalidField("boardId"));
            }
        }
        Ok(())
    }
}
