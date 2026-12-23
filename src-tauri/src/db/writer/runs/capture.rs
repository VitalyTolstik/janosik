use super::*;

pub(in crate::db::writer) struct State {
    pub version: i64,
    pub deleted_at: Option<i64>,
    pub snapshot: Value,
}

pub(in crate::db::writer) async fn states<'a>(
    db: &mut SqliteConnection,
    board: &str,
    keys: impl Iterator<Item = &'a String>,
    before: bool,
) -> Result<BTreeMap<String, State>, WriteError> {
    let ids = keys.filter_map(|k| k.split_once(':')).collect::<Vec<_>>();
    let rows = sqlx::query_as::<_, (String, i64, Option<i64>, Option<Json<Value>>)>(include_str!(
        "states.sql"
    ))
    .bind(board)
    .bind(Json(ids))
    .bind(before)
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(touch, version, deleted_at, snapshot)| {
            (
                touch,
                State {
                    version,
                    deleted_at,
                    snapshot: snapshot.map_or(Value::Null, |Json(v)| v),
                },
            )
        })
        .collect())
}

pub(in crate::db::writer) struct Seed {
    board: String,
    command: String,
    before: BTreeMap<String, State>,
    inverse: Option<Value>,
}

pub(in crate::db::writer) async fn capture(
    db: &mut SqliteConnection,
    cmd: &Command,
) -> Result<Option<Seed>, WriteError> {
    if cmd.actor.token_id.is_none() {
        return Ok(None);
    }
    seed(db, cmd).await.map(Some)
}

pub(super) async fn seed(db: &mut SqliteConnection, cmd: &Command) -> Result<Seed, WriteError> {
    let a = &cmd.action;
    let mut keys = std::collections::BTreeSet::from([format!("board:{}", cmd.board_id)]);
    for (field, kind) in [
        ("cardId", "card"),
        ("columnId", "column"),
        ("fromColumnId", "column"),
        ("toColumnId", "column"),
        ("epicId", "epic"),
        ("labelId", "label"),
        ("checklistId", "checklist"),
        ("itemId", "checklistItem"),
    ] {
        if let Some(id) = a[field].as_str() {
            keys.insert(format!("{kind}:{id}"));
        }
    }
    let before = states(db, &cmd.board_id, keys.iter(), true).await?;
    let inverse = super::inverse::build(cmd, &before);
    Ok(Seed {
        board: cmd.board_id.clone(),
        command: cmd.command_id.clone(),
        before,
        inverse,
    })
}

pub(in crate::db::writer) async fn finalize(
    db: &mut SqliteConnection,
    seed: Option<Seed>,
    receipt: &Receipt,
    now: i64,
) -> Result<(), WriteError> {
    let Some(mut seed) = seed else { return Ok(()) };
    let versions = receipt.response["versions"]
        .as_object()
        .ok_or(WriteError::Corrupt)?;
    let post = states(db, &seed.board, versions.keys(), false).await?;
    let board_version = seed
        .before
        .get(&format!("board:{}", seed.board))
        .ok_or(WriteError::Corrupt)?
        .version;
    let mut entities = Vec::with_capacity(versions.len());
    for key in versions.keys() {
        let (_, id) = key.split_once(':').ok_or(WriteError::Corrupt)?;
        let before = seed.before.remove(key);
        let after = post.get(key);
        entities.push(Entity {
            touch: key.clone(),
            id: id.to_owned(),
            exists: before.is_some(),
            version: before.as_ref().map_or(0, |s| s.version),
            snapshot: before.map_or(Value::Null, |s| s.snapshot),
            post_version: after.map(|s| s.version),
            post_deleted_at: after.and_then(|s| s.deleted_at),
        });
    }
    // A no-op needs a retained entry for completeness but must never delete
    // an existing row just because the original action was named ADD_*.
    let inverse = if entities.is_empty() {
        None
    } else {
        seed.inverse
    };
    let data = Preimage {
        schema_version: 1,
        board_version,
        post_board_revision: Some(
            sqlx::query_scalar("SELECT aggregateRevision FROM Board WHERE id=?")
                .bind(&seed.board)
                .fetch_one(&mut *db)
                .await?,
        ),
        entities,
        inverse,
    };
    // The compact desktop undo record shares this primary key. Keep its
    // private kind, target and placement fields intact for RESTORE_*.
    sqlx::query(
        "INSERT INTO CommandPreimage(commandId,boardId,createdAt,data) VALUES(?,?,?,?)
         ON CONFLICT(commandId,createdAt) DO UPDATE SET data=json_set(CommandPreimage.data,
            '$.schemaVersion',1,'$.boardVersion',excluded.data->>'boardVersion',
            '$.entities',excluded.data->'entities','$.inverse',excluded.data->'inverse')
         WHERE CommandPreimage.boardId=excluded.boardId",
    )
    .bind(seed.command)
    .bind(seed.board)
    .bind(now)
    .bind(Json(data))
    .execute(db)
    .await?;
    Ok(())
}
