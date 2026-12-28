use super::*;

pub(super) fn placements<'a>(
    content: &BoardContent<'a>,
) -> Result<BTreeMap<&'a str, (&'a str, i64)>> {
    let mut places = BTreeMap::new();
    let mut columns = BTreeSet::new();
    for col in content.columns {
        let id = input::id(&col["id"])?;
        if !columns.insert(id) || !col["cardIds"].is_array() {
            return Err(WriteError::Invalid);
        }
        for (i, key) in array(col, "cardIds", 1000)?.iter().enumerate() {
            let key = input::id(key)?;
            if !content.cards.contains_key(key) || places.insert(key, (id, i as i64)).is_some() {
                return Err(WriteError::Invalid);
            }
        }
    }
    for (id, card) in content.cards {
        if input::id(&card["id"])? != id {
            return Err(WriteError::Invalid);
        }
        if places.contains_key(id.as_str()) == optional_date(&card["archivedAt"])?.is_some() {
            return Err(WriteError::InvalidField("cardIds"));
        }
    }
    Ok(places)
}

pub(super) async fn write(
    db: &mut SqliteConnection,
    t: &mut Target,
    content: &BoardContent<'_>,
    version: u32,
) -> Result<()> {
    let places = placements(content)?;
    let mut orphan = None;
    for (old, c) in content.cards {
        let id = t.cards.add(old)?;
        let archived = optional_date(&c["archivedAt"])?;
        let origin = c["archivedFromColumnId"]
            .as_str()
            .and_then(|v| t.columns.0.get(v))
            .cloned();
        let (column, pos) = match places.get(old.as_str()) {
            Some(&(column, pos)) => (t.columns.get(column)?.to_owned(), pos),
            None => {
                let parent = if let Some(origin) = &origin {
                    origin.clone()
                } else if let Some(first) = t.columns.0.values().next() {
                    first.clone()
                } else {
                    if orphan.is_none() {
                        let id = format!("orphan:{}", t.id);
                        sqlx::query("INSERT INTO [Column](id,boardId,title,position,deletedAt,updatedAt) VALUES(?,?,'Archive',0,?,?)")
                            .bind(&id).bind(&t.id).bind(t.now).bind(t.now).execute(&mut *db).await?;
                        orphan = Some(id);
                    }
                    orphan.clone().ok_or(WriteError::Corrupt)?
                };
                (parent, 0)
            }
        };
        let description = if c["description"].is_null() {
            None
        } else {
            Some(media::rewrite(
                t,
                c["description"].as_str().ok_or(WriteError::Invalid)?,
                64_000,
            )?)
        };
        let epic = if version < 4 || c["epicId"].is_null() {
            None
        } else {
            Some(t.epics.get(input::id(&c["epicId"])?)?)
        };
        let (kind, color) = cover(&c["cover"])?;
        let priority = if c["priority"].is_null() {
            None
        } else {
            let value = c["priority"].as_str().ok_or(WriteError::Invalid)?;
            if !matches!(
                value,
                "blocker" | "highest" | "high" | "medium" | "low" | "lowest"
            ) {
                return Err(WriteError::Invalid);
            }
            Some(value)
        };
        let task = |field: &str| -> Result<Vec<String>> {
            array(c, field, 50)?
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .filter(|s| s.encode_utf16().count() <= 500)
                        .map(str::to_owned)
                        .ok_or(WriteError::Invalid)
                })
                .collect()
        };
        let key = super::super::create::allocate_key(db, &t.id, t.now).await?;
        sqlx::query(
            "INSERT INTO Card(id,issueKey,columnId,epicId,title,description,descriptionLength,
                coverType,coverValue,dueDate,priority,assigneeId,acceptanceCriteria,definitionOfDone,
                archivedAt,archivedFromColumnId,position,createdAt,updatedAt,lastActorId)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
        ).bind(&id).bind(key).bind(column).bind(epic).bind(input::text(&c["title"],300)?)
         .bind(&description).bind(description.as_ref().map_or(0,|s|s.encode_utf16().count() as i64))
         .bind(kind).bind(color).bind(optional_date(&c["dueDate"])?).bind(priority)
         .bind(t.owner(&c["assigneeId"])?).bind(Json(task("acceptanceCriteria")?))
         .bind(Json(task("definitionOfDone")?)).bind(archived).bind(origin)
         .bind(pos).bind(date(&c["createdAt"])?).bind(date(&c["updatedAt"])?).bind(&t.actor.user_id)
         .execute(&mut *db).await?;
        children(db, t, &id, c).await?;
    }
    links(db, t, content.cards).await
}

async fn children(db: &mut SqliteConnection, t: &Target, id: &str, c: &Value) -> Result<()> {
    let mut seen = BTreeSet::new();
    let mut labels = array(c, "labelIds", 20)?;
    if c.get("labelIds").is_none() && !c["labelId"].is_null() {
        labels = std::slice::from_ref(&c["labelId"]);
    }
    for (i, v) in labels.iter().enumerate() {
        let label = t.labels.get(input::id(v)?)?;
        if !seen.insert(label) {
            return Err(WriteError::Invalid);
        }
        sqlx::query("INSERT INTO CardLabel(cardId,labelId,position) VALUES(?,?,?)")
            .bind(id)
            .bind(label)
            .bind(i as i64)
            .execute(&mut *db)
            .await?;
    }
    let mut list_ids = BTreeSet::new();
    for (i, list) in array(c, "checklists", 20)?.iter().enumerate() {
        if !list_ids.insert(input::id(&list["id"])?) || !list["items"].is_array() {
            return Err(WriteError::Invalid);
        }
        let key = create_id();
        sqlx::query("INSERT INTO Checklist(id,cardId,title,position) VALUES(?,?,?,?)")
            .bind(&key)
            .bind(id)
            .bind(input::text(&list["title"], 100)?)
            .bind(i as i64)
            .execute(&mut *db)
            .await?;
        let mut item_ids = BTreeSet::new();
        for (index, item) in array(list, "items", 100)?.iter().enumerate() {
            if !item_ids.insert(input::id(&item["id"])?) {
                return Err(WriteError::Invalid);
            }
            sqlx::query(
                "INSERT INTO ChecklistItem(id,checklistId,text,done,position) VALUES(?,?,?,?,?)",
            )
            .bind(create_id())
            .bind(&key)
            .bind(input::text(&item["text"], 500)?)
            .bind(item["done"].as_bool().ok_or(WriteError::Invalid)?)
            .bind(index as i64)
            .execute(&mut *db)
            .await?;
        }
    }
    Ok(())
}

async fn links(
    db: &mut SqliteConnection,
    t: &Target,
    source: &serde_json::Map<String, Value>,
) -> Result<()> {
    let mut pairs = BTreeSet::new();
    let mut ids = BTreeSet::new();
    let mut edges = BTreeMap::<&str, Vec<&str>>::new();
    let mut incoming = BTreeMap::<&str, usize>::new();
    for (old, c) in source {
        let from = t.cards.get(old)?;
        for (i, link) in array(c, "links", 50)?.iter().enumerate() {
            let to = t.cards.get(input::id(&link["targetCardId"])?)?;
            let kind = input::id(&link["type"])?;
            if !matches!(kind, "blocks" | "relates_to" | "duplicates")
                || from == to
                || !pairs.insert((from.min(to), from.max(to)))
                || !ids.insert(input::id(&link["id"])?)
            {
                return Err(WriteError::InvalidField("links"));
            }
            if kind == "blocks" {
                edges.entry(from).or_default().push(to);
                incoming.entry(from).or_default();
                *incoming.entry(to).or_default() += 1;
            }
            sqlx::query(
                "INSERT INTO CardLink(id,boardId,fromCardId,toCardId,type,position,createdAt)
                 VALUES(?,?,?,?,?,?,?)",
            )
            .bind(create_id())
            .bind(&t.id)
            .bind(from)
            .bind(to)
            .bind(kind)
            .bind(i as i64)
            .bind(t.now)
            .execute(&mut *db)
            .await?;
        }
    }
    // A non-recursive topological walk also bounds very long input chains.
    let mut ready = incoming
        .iter()
        .filter_map(|(&k, &n)| (n == 0).then_some(k))
        .collect::<Vec<_>>();
    while let Some(from) = ready.pop() {
        for to in edges.remove(from).unwrap_or_default() {
            let count = incoming.get_mut(to).ok_or(WriteError::Invalid)?;
            *count -= 1;
            if *count == 0 {
                ready.push(to);
            }
        }
    }
    if !edges.is_empty() {
        return Err(WriteError::InvalidField("links"));
    }
    Ok(())
}
