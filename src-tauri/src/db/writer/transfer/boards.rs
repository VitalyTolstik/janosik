use super::*;

pub(super) async fn write(
    db: &mut SqliteConnection,
    t: &mut Target,
    b: &Value,
    version: u32,
) -> Result<()> {
    input::id(&b["id"])?;
    if !b["columns"].is_array() || !b["labels"].is_array() || !b["cards"].is_object() {
        return Err(WriteError::InvalidField("boards"));
    }
    let mut style =
        t.command(json!({"type":"SET_BOARD_COLUMN_STYLE","columnStyle":b["columnStyle"]}));
    columns::prepare(&mut style, t.now)?;
    let policy = b.get("agentPolicy").filter(|p| !p.is_null());
    if let Some(policy) = policy {
        approvals::settings::validate(policy)?;
    }
    let epics = if version >= 4 {
        // Undo can restore more epics than the create limit. Import is
        // bounded by the manifest size and still validates every epic.
        array(b, "epics", usize::MAX)?
    } else {
        &[]
    };
    sqlx::query(
        "INSERT INTO Board(id,title,columnStyle,agentPolicy,archivedAt,lastEpicNumber,createdAt,updatedAt)
         VALUES(?,?,?,?,?,?,?,?)"
    ).bind(&t.id).bind(input::text(&b["title"],100)?).bind(style.action["columnStyle"].as_str())
     .bind(policy.map(Json)).bind(optional_date(&b["archivedAt"])?).bind(epics.len() as i64)
     .bind(date(&b["createdAt"])?).bind(date(&b["updatedAt"])?).execute(&mut *db).await?;
    namespace(db, t).await?;
    for (index, col) in array(b, "columns", columns::COLUMN_LIMIT)?
        .iter()
        .enumerate()
    {
        let id = t.columns.add(input::id(&col["id"])?)?;
        let (kind, color) = cover(&col["accent"])?;
        let limit = if col["wipLimit"].is_null() {
            None
        } else {
            Some(
                col["wipLimit"]
                    .as_i64()
                    .filter(|n| (1..=99).contains(n))
                    .ok_or(WriteError::Invalid)?,
            )
        };
        let created = date(&col["createdAt"])?;
        sqlx::query(
            "INSERT INTO [Column](id,boardId,title,wipLimit,accentType,accentValue,position,createdAt,updatedAt)
             VALUES(?,?,?,?,?,?,?,?,?)"
        ).bind(id).bind(&t.id).bind(input::text(&col["title"],100)?).bind(limit).bind(kind).bind(color)
         .bind(index as i64).bind(created).bind(created).execute(&mut *db).await?;
    }
    for (i, label) in array(b, "labels", 50)?.iter().enumerate() {
        let mut cmd = t.command(json!({"type":"ADD_LABEL","label":label}));
        labels::prepare(&mut cmd, t.now)?;
        let id = t.labels.add(input::id(&label["id"])?)?;
        sqlx::query("INSERT INTO Label(id,boardId,name,color,position) VALUES(?,?,?,?,?)")
            .bind(id)
            .bind(&t.id)
            .bind(label["name"].as_str())
            .bind(label["color"].as_str())
            .bind(i as i64)
            .execute(&mut *db)
            .await?;
    }
    for (i, epic) in epics.iter().enumerate() {
        let mut cmd = t.command(json!({"type":"ADD_EPIC","epic":epic}));
        epics::prepare(&mut cmd, t.now)?;
        let e = &cmd.action["epic"];
        let id = t.epics.add(input::id(&e["id"])?)?;
        sqlx::query(
            "INSERT INTO Epic(id,boardId,title,description,status,ownerId,startDate,dueDate,
                position,issueNumber,completedAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
        ).bind(id).bind(&t.id).bind(e["title"].as_str()).bind(e["description"].as_str())
         .bind(e["status"].as_str()).bind(t.owner(&e["ownerId"])?).bind(optional_date(&e["startDate"])?)
         .bind(optional_date(&e["dueDate"])?).bind(i as i64).bind(i as i64+1)
         .bind(optional_date(&e["completedAt"])?).bind(date(&e["createdAt"])?).bind(date(&e["updatedAt"])?)
         .execute(&mut *db).await?;
    }
    if !b["workflow"].is_null() {
        set_workflow(db, t, &b["workflow"]).await?;
    }
    Ok(())
}

// The source prefix and old issue keys are not suggestions. Reserve a
// separate namespace instead, including when re-importing the same board.
async fn namespace(db: &mut SqliteConnection, t: &Target) -> Result<()> {
    for _ in 0..5 {
        let prefix = create_id()[..8].to_ascii_uppercase();
        let row=sqlx::query(
            "INSERT INTO BoardCardKeyNamespace(id,prefix,boardId,backfillCompletedAt,createdAt,updatedAt)
             VALUES(?,?,?,?,?,?) ON CONFLICT(prefix) DO NOTHING"
        ).bind(create_id()).bind(prefix).bind(&t.id).bind(t.now).bind(t.now).bind(t.now)
         .execute(&mut *db).await?;
        if row.rows_affected() == 1 {
            return Ok(());
        }
    }
    Err(WriteError::Exhausted)
}

async fn set_workflow(db: &mut SqliteConnection, t: &Target, source: &Value) -> Result<()> {
    let mut cmd = t.command(json!({"type":"SET_BOARD_WORKFLOW","workflow":source}));
    workflow::prepare(&mut cmd, t.now)?;
    let w = &mut cmd.action["workflow"];
    let remap = |v: &Value| {
        v.as_str()
            .and_then(|id| t.columns.0.get(id))
            .cloned()
            .map(Value::String)
    };
    if let Some(new) = remap(&w["initialColumnId"]) {
        w["initialColumnId"] = new;
    } else {
        w.as_object_mut()
            .ok_or(WriteError::Invalid)?
            .remove("initialColumnId");
    }
    let done = w["doneColumnIds"]
        .as_array()
        .ok_or(WriteError::Invalid)?
        .iter()
        .filter_map(remap)
        .collect();
    w["doneColumnIds"] = Value::Array(done);
    let transitions = w["transitions"].as_array_mut().ok_or(WriteError::Invalid)?;
    transitions.retain_mut(|edge| {
        for key in ["fromColumnId", "toColumnId"] {
            if !edge[key].is_null() {
                let Some(new) = remap(&edge[key]) else {
                    return false;
                };
                edge[key] = new;
            }
        }
        edge["id"] = json!(create_id());
        true
    });
    // Never silently disable a restrictive workflow with invalid edges.
    workflow::prepare(&mut cmd, t.now)?;
    workflow::check(db, &cmd).await?;
    sqlx::query("UPDATE Board SET workflow=? WHERE id=?")
        .bind(Json(&cmd.action["workflow"]))
        .bind(&t.id)
        .execute(db)
        .await?;
    Ok(())
}
