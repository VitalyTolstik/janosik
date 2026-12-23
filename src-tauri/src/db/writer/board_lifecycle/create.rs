use super::*;
use crate::db::writer::transfer::{self, Envelope, Import};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;
use time::{Date, Month};

// Generated from shared/src/board-{starter,template-plan}.ts. For the
// regeneration command see generate-templates.mjs next to this module.
static TEMPLATES: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("templates.json")).expect("board templates")
});

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Create {
    title: String,
    template: Option<String>,
    template_locale: Option<String>,
    template_date: Option<String>,
    template_utc_offset_minutes: Option<i64>,
}

fn midnight(value: &str) -> Option<i64> {
    let mut parts = value.split('-');
    let year = parts.next()?.parse().ok()?;
    let month = Month::try_from(parts.next()?.parse::<u8>().ok()?).ok()?;
    let day = parts.next()?.parse().ok()?;
    let date = Date::from_calendar_date(year, month, day).ok()?;
    (year >= 1970 && date.to_string() == value)
        .then(|| date.midnight().assume_utc().unix_timestamp() * 1000)
}

impl Create {
    fn parse(body: Value) -> Result<Self, WriteError> {
        let mut data: Self = serde_json::from_value(body).map_err(|_| WriteError::Invalid)?;
        data.title = input::trim(&data.title).to_owned();
        if data.title.is_empty()
            || data.title.encode_utf16().count() > 100
            || data.title.contains('\0')
        {
            return Err(WriteError::InvalidField("title"));
        }
        if data.template.is_none()
            && (data.template_locale.is_some()
                || data.template_date.is_some()
                || data.template_utc_offset_minutes.is_some())
        {
            return Err(WriteError::InvalidField("template"));
        }
        if data.template.is_some() {
            data.template_locale.get_or_insert_with(|| "en".into());
        }
        Ok(data)
    }

    fn render(self, now: i64) -> Result<Value, WriteError> {
        let mut board = if let Some(name) = self.template {
            let plan = TEMPLATES
                .get(&name)
                .ok_or(WriteError::InvalidField("template"))?;
            let locale = self.template_locale.as_deref().unwrap_or("en");
            plan.get(locale)
                .ok_or(WriteError::InvalidField("templateLocale"))?
                .clone()
        } else {
            json!({"columns":[], "labels":[], "cards":{}})
        };
        let start = match self.template_date {
            Some(date) => midnight(&date).ok_or(WriteError::InvalidField("templateDate"))?,
            None => now.div_euclid(DAY) * DAY,
        };
        let offset = self.template_utc_offset_minutes.unwrap_or(0);
        if !(-840..=840).contains(&offset) {
            return Err(WriteError::InvalidField("templateUtcOffsetMinutes"));
        }
        board["id"] = json!("local");
        board["title"] = json!(self.title);
        board["createdAt"] = json!(now);
        board["updatedAt"] = json!(now);
        for col in board["columns"].as_array_mut().ok_or(WriteError::Corrupt)? {
            col["createdAt"] = json!(now);
        }
        for card in board["cards"]
            .as_object_mut()
            .ok_or(WriteError::Corrupt)?
            .values_mut()
        {
            card["createdAt"] = json!(now);
            card["updatedAt"] = json!(now);
            if let Some(ms) = card["dueDate"].as_i64() {
                card["dueDate"] = json!(start + ms - offset * 60_000);
            }
        }
        Ok(board)
    }
}

pub(super) async fn board(
    db: &mut SqliteConnection,
    actor: Actor,
    body: Value,
    key: Option<String>,
    now: i64,
) -> Reply {
    let request = Create::parse(body)?;
    let digest = hex::encode(Sha256::digest(
        serde_json::to_vec(&request).map_err(|_| WriteError::Corrupt)?,
    ));
    let user = actor.user_id.clone();
    if let Some(key) = &key {
        let previous = sqlx::query_as::<_, (String, String)>(
            "SELECT requestHash,resourceId FROM IdempotencyRecord WHERE scope='create_board'
             AND actorKey=? AND key=? AND expiresAt>?",
        )
        .bind(&user)
        .bind(key)
        .bind(now)
        .fetch_optional(&mut *db)
        .await?;
        if let Some((hash, id)) = previous {
            if hash != digest {
                return Err(WriteError::IdentityConflict);
            }
            return Ok(Receipt {
                response: json!({"id":id}),
                replayed: true,
            });
        }
    }

    // Reuse the validated import path, including a fresh board namespace
    // and fresh child ids. The create and import retry scopes are distinct.
    let import = Import {
        actor,
        data: Envelope {
            app: "janosik".into(),
            schema_version: 4,
            exported_at: now,
            boards: vec![request.render(now)?],
        },
        comments: vec![],
        files: vec![],
        key: None,
        digest: String::new(),
    };
    let receipt = transfer::apply(db, import, now).await?;
    if let Some(key) = key {
        let id = receipt.response["id"].as_str().ok_or(WriteError::Corrupt)?;
        sqlx::query(
            "INSERT INTO IdempotencyRecord(id,scope,actorKey,key,requestHash,status,responseStatus,resourceId,createdAt,expiresAt)
             VALUES(?,'create_board',?,?,?,'completed',201,?,?,?)
             ON CONFLICT(scope,actorKey,key) DO UPDATE SET requestHash=excluded.requestHash,
             resourceId=excluded.resourceId,createdAt=excluded.createdAt,expiresAt=excluded.expiresAt"
        ).bind(cuid2::create_id()).bind(&user).bind(key).bind(digest).bind(id)
         .bind(now).bind(now+DAY).execute(db).await?;
    }
    Ok(receipt)
}
