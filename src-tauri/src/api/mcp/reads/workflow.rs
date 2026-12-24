//! Read the configured graph and preview moves on a consistent card snapshot.
//! The writer still checks mutable permissions and capacity at commit.
use super::*;
use crate::db::writer::{at_capacity, meets_definition_of_done};
use crate::policy::{Operation, PolicyGate};

fn graph(view: &Value) -> Value {
    let columns = &view["columns"];
    let workflow = &view["board"]["workflow"];
    let title = |key: &Value| {
        if key.is_null() {
            json!("Any")
        } else {
            by_id(columns, key).map_or_else(|| key.clone(), |column| column["title"].clone())
        }
    };
    let initial = by_id(columns, &workflow["initialColumnId"]).or_else(|| rows(columns).first());
    let mut done: Vec<_> = rows(&workflow["doneColumnIds"])
        .iter()
        .filter(|key| by_id(columns, key).is_some())
        .collect();
    if done.is_empty() {
        if let Some(last) = rows(columns).last() {
            done.push(&last["id"]);
        }
    }
    let transitions:Vec<_>=rows(&workflow["transitions"]).iter().map(|edge|{
        json!({
            "id":edge["id"], "fromColumnId":edge["fromColumnId"],"fromTitle":title(&edge["fromColumnId"]),
            "toColumnId":edge["toColumnId"],"toTitle":title(&edge["toColumnId"]),
            "roles":edge.get("allowedRoles").cloned().unwrap_or_else(||json!(["ADMIN","MEMBER"])),
            "conditions":rows(&edge["conditions"]),"label":edge["label"], "enabled":edge["enabled"]!=false,
        })
    }).collect();
    json!({
        "enabled":workflow["enabled"]==true, "present":!workflow.is_null(), "schemaVersion":workflow["schemaVersion"],
        "initialColumnId":initial.map(|c|&c["id"]),"initialColumnTitle":initial.map(|c|&c["title"]),
        "doneColumnIds":done,"doneColumnTitles":done.iter().map(|id|title(id)).collect::<Vec<_>>(),
        "columns":rows(columns).iter().map(|col|json!({"id":col["id"],"title":col["title"],"wipLimit":col["wipLimit"]})).collect::<Vec<_>>(),
        "transitions":transitions,"card":null,"seq":view["seq"]
    })
}

fn satisfied(card: &Value, condition: &Value) -> bool {
    match s(condition) {
        "requireAssignee" => !s(&card["assigneeId"]).is_empty(),
        "requireDueDate" => card["dueDate"].is_number(),
        "requireDescription" => s(&card["description"])
            .chars()
            .any(|c| c != '\u{feff}' && (c == '\u{85}' || !c.is_whitespace())),
        "requireChecklistsDone" => rows(&card["checklists"])
            .iter()
            .flat_map(|list| rows(&list["items"]))
            .all(|item| item["done"] == true),
        _ => false,
    }
}

// A PAT inherits the owner's role in the workflow, but that role cannot
// confer a scope the token lacks. Done classification survives disabled rules.
struct Permissions {
    edit: Option<&'static str>,
    done: Option<&'static str>,
}

async fn permissions(
    ctx: &Context,
    db: &mut sqlx::SqliteConnection,
    board: &str,
) -> Result<Permissions, WriteError> {
    let now = sqlx::query_scalar("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)")
        .fetch_one(&mut *db)
        .await?;
    let actor = ctx.principal.actor();
    let reason = |result| match result {
        Ok(()) => Ok(None),
        Err(WriteError::ScopeDenied) => Ok(Some("scope_denied")),
        Err(WriteError::Paused) => Ok(Some("agent_paused")),
        Err(WriteError::Archived) => Ok(Some("board_archived")),
        Err(WriteError::ApprovalRequired) => Ok(Some("approval_required")),
        Err(other) => Err(other),
    };
    Ok(Permissions {
        edit: reason(PolicyGate::check(db, &actor, Some(board), Operation::Edit, now).await)?,
        done: reason(PolicyGate::check(db, &actor, Some(board), Operation::EnterDone, now).await)?,
    })
}

fn evaluate(
    graph: &Value,
    card: &Value,
    from: &Value,
    to: &Value,
    role: &Value,
) -> (&'static str, Vec<Value>) {
    if graph["enabled"] == true {
        // A specific edge takes precedence even when a wildcard would allow more.
        let edge = rows(&graph["transitions"])
            .iter()
            .filter(|t| t["enabled"] == true && t["toColumnId"] == to["id"])
            .filter(|t| t["fromColumnId"].is_null() || t["fromColumnId"] == from["id"])
            .max_by_key(|t| !t["fromColumnId"].is_null());
        let Some(edge) = edge else {
            return ("transition_not_allowed", vec![]);
        };
        if !rows(&edge["roles"]).contains(role) {
            return ("role_not_allowed", vec![]);
        }
        let failed: Vec<_> = rows(&edge["conditions"])
            .iter()
            .filter(|key| !satisfied(card, key))
            .cloned()
            .collect();
        if !failed.is_empty() {
            return ("condition_failed", failed);
        }
    }
    ("allowed", vec![])
}

fn check_card(
    view: &Value,
    graph: &Value,
    detail: &Value,
    access: &Permissions,
    definition_met: bool,
) -> Value {
    let board = &view["board"];
    let card = &detail["card"];
    let from =
        by_id(&view["columns"], &detail["columnId"]).filter(|_| card["archivedAt"].is_null());
    let mut targets = Vec::new();
    let mut allowed = Vec::new();
    for to in rows(&view["columns"]) {
        if from.is_some_and(|c| c["id"] == to["id"]) {
            continue;
        }
        let done = rows(&graph["doneColumnIds"]).contains(&to["id"]);
        let (code, failed) = match from {
            None => ("card_not_found", vec![]),
            Some(source) => match if done { access.done } else { access.edit } {
                Some(reason) => (reason, vec![]),
                None => evaluate(graph, card, source, to, &board["role"]),
            },
        };
        let code = match code {
            "allowed" if done && !definition_met => "definition_of_done",
            "allowed"
                if at_capacity(
                    to["count"].as_i64().unwrap_or_default(),
                    to["wipLimit"].as_i64(),
                ) =>
            {
                "wip_limit"
            }
            code => code,
        };
        if code == "allowed" {
            allowed.push(&to["id"]);
        }
        targets.push(
            json!({"columnId":to["id"],"title":to["title"],"allowed":code=="allowed",
            "code":code,"failedConditions":failed}),
        );
    }
    json!({"id":card["id"],"title":card["title"],"columnId":from.map(|c|&c["id"]),
        "columnTitle":from.map(|c|&c["title"]),"role":board["role"],"allowedToColumnIds":allowed,"targets":targets})
}

fn conditions(keys: &Value) -> String {
    rows(keys)
        .iter()
        .map(|key| match s(key) {
            "requireAssignee" => "needs an assignee",
            "requireDueDate" => "needs a due date",
            "requireDescription" => "needs a description",
            "requireChecklistsDone" => "all checklist items must be done",
            _ => "unsupported condition",
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn markdown(data: &Value) -> String {
    let transitions = rows(&data["transitions"]);
    let control = if data["present"] == true {
        format!(
            "**{}** · {} transition(s)",
            if data["enabled"] == true {
                "enabled"
            } else {
                "disabled"
            },
            transitions.len()
        )
    } else {
        "**not configured** — permissions and WIP limits still apply.".to_owned()
    };
    let done = rows(&data["doneColumnTitles"])
        .iter()
        .map(s)
        .collect::<Vec<_>>()
        .join(", ");
    let mut text = format!(
        "# Workflow\n\nControl: {control}\nInitial column: {}\nDone column(s): {}",
        data["initialColumnTitle"].as_str().unwrap_or("—"),
        if done.is_empty() { "—" } else { &done }
    );
    if !transitions.is_empty() {
        text.push_str("\n\n## Transitions\n");
        for edge in transitions {
            let roles = rows(&edge["roles"])
                .iter()
                .map(s)
                .collect::<Vec<_>>()
                .join(" / ");
            text.push_str(&format!(
                "\n- **{} → {}** · {roles}",
                s(&edge["fromTitle"]),
                s(&edge["toTitle"])
            ));
            if !rows(&edge["conditions"]).is_empty() {
                text.push_str(&format!(
                    " · conditions: {}",
                    conditions(&edge["conditions"])
                ));
            }
            if edge["enabled"] == false {
                text.push_str(" (disabled)");
            }
        }
    }
    let card = &data["card"];
    if !card.is_null() {
        text.push_str(&format!(
            "\n\n## Card check: {}\n\nCurrent column: {} · role: {}",
            s(&card["title"]),
            card["columnTitle"].as_str().unwrap_or("—"),
            card["role"].as_str().unwrap_or("unknown")
        ));
        if rows(&card["targets"]).is_empty() {
            text.push_str("\n- No other column on this board.");
        }
        for target in rows(&card["targets"]) {
            text.push_str(&format!("\n- **{}** — ", s(&target["title"])));
            if target["allowed"] == true {
                text.push_str("allowed");
                continue;
            }
            let reason = match s(&target["code"]) {
                "condition_failed" => {
                    format!("conditions: {}", conditions(&target["failedConditions"]))
                }
                "role_not_allowed" => "your role is not allowed".into(),
                "scope_denied" => "the API key lacks permission".into(),
                "agent_paused" => "agent access is paused".into(),
                "board_archived" => "the board is archived".into(),
                "approval_required" => "approval required".into(),
                "definition_of_done" => {
                    "finish the Definition of Done checklist and provide evidence".into()
                }
                "wip_limit" => "the column is full".into(),
                _ => "no transition from this column".into(),
            };
            text.push_str(&format!("blocked ({reason})"));
        }
    }
    text
}

pub(super) async fn get(ctx: &Context, args: &Value) -> Result<Value, Value> {
    let board = arg(args, "boardId")?;
    for _ in 0..2 {
        let view = summary(ctx, board).await?;
        let mut data = graph(&view);
        if let Some(card) = args["cardId"].as_str() {
            let card = id(card)?;
            let mut snap = snapshot(&ctx.state, &ctx.principal, board)
                .await
                .map_err(denied)?;
            if view["seq"] != snap.seq || view["aggregateRevision"] != snap.revision {
                continue;
            }
            let access = permissions(ctx, &mut snap.tx, board)
                .await
                .map_err(denied)?;
            let done = done_columns(&mut snap.tx, board, false)
                .await
                .map_err(denied)?;
            let detail = match card_details(&mut snap.tx, board, &[card], &done).await {
                Err(WriteError::NotFound) => {
                    let mut absent=error("not_found",format!("Error: card {card} is not on board {board}. Read the board with janosik_get_board for current ids."));
                    absent["structuredContent"]["resource"] = json!("card");
                    return Err(absent);
                }
                other => other.map_err(denied)?.pop().ok_or_else(stale)?,
            };
            // A move between different Done columns also enters Done. Reordering
            // within the current column is not a transition.
            let definition_met = match detail["columnId"].as_str() {
                Some(from)
                    if access.done.is_none()
                        && detail["card"]["archivedAt"].is_null()
                        && done.iter().any(|id| id != from) =>
                {
                    meets_definition_of_done(&mut snap.tx, board, card, from)
                        .await
                        .map_err(denied)?
                }
                _ => true,
            };
            snap.tx.commit().await.map_err(|e| denied(e.into()))?;
            data["card"] = check_card(&view, &data, &detail, &access, definition_met);
        }
        let text = markdown(&data);
        return Ok(respond(args, data, text));
    }
    Err(stale())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{access_tests::Site, mcp::testing::worker};

    #[test]
    fn preview_uses_platform_capacity_without_a_wip_limit() {
        let view = json!({"columns":[{"id":"a"},{"id":"b","count":1000}]});
        let access = Permissions {
            edit: None,
            done: None,
        };
        let detail = json!({"columnId":"a","card":{"id":"card"}});
        let preview = check_card(&view, &graph(&view), &detail, &access, true);
        assert_eq!(preview["targets"][0]["code"], "wip_limit");
        assert_eq!(preview["allowedToColumnIds"], json!([]));
        let unfinished = check_card(&view, &graph(&view), &detail, &access, false);
        assert_eq!(unfinished["targets"][0]["code"], "definition_of_done");
    }

    #[test]
    fn specific_rules_win_and_archived_cards_have_no_source() {
        let view = json!({"board":{"role":"ADMIN","workflow":{
            "enabled":true,"schemaVersion":1,"initialColumnId":"deleted","doneColumnIds":["deleted"],
            "transitions":[
                {"id":"any","fromColumnId":null,"toColumnId":"b"},
                {"id":"pair","fromColumnId":"a","toColumnId":"b","conditions":["requireDescription","requireChecklistsDone"]}
            ]}},"columns":[{"id":"a","title":"Start"},{"id":"b","title":"End"}]});
        let data = graph(&view);
        assert_eq!(data["initialColumnId"], "a");
        assert_eq!(data["doneColumnIds"], json!(["b"]));
        assert_eq!(data["transitions"][0]["fromTitle"], "Any");
        let access = Permissions {
            edit: None,
            done: None,
        };
        let mut detail = json!({"columnId":"a","card":{"id":"c","title":"Card","description":"  ",
            "checklists":[{"items":[{"done":false}]}]}});
        let check = check_card(&view, &data, &detail, &access, true);
        assert_eq!(
            check["targets"][0]["failedConditions"],
            json!(["requireDescription", "requireChecklistsDone"])
        );
        detail["card"]["archivedAt"] = json!(7);
        let archived = check_card(&view, &data, &detail, &access, true);
        assert!(archived["columnId"].is_null());
        assert_eq!(archived["allowedToColumnIds"], json!([]));
    }

    #[tokio::test]
    async fn done_preview_tracks_evidence_and_unfinished_checklists_for_a_reviewer(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let site = Site::new(dir.path()).await;
        let ctx = worker(&site).await;
        let db = &site.profile.pool;
        sqlx::raw_sql(
            r#"UPDATE ApiToken SET scopePreset='reviewer',trustedCi=1;
               UPDATE Board SET workflow=NULL;
               INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
               SELECT 'c',id,'Review',0,1,'[]','["Reviewed"]' FROM [Column] WHERE position=0;"#,
        )
        .execute(db)
        .await?;
        let args = json!({"boardId":site.board,"cardId":"c"});
        let missing = get(&ctx, &args).await.unwrap();
        let data = &missing["structuredContent"];
        let source = &data["columns"][0]["id"];
        let working = &data["columns"][1]["id"];
        let done = &data["columns"][2]["id"];
        assert_eq!(data["card"]["allowedToColumnIds"], json!([working]));
        assert_eq!(data["card"]["targets"][1]["code"], "definition_of_done");
        assert!(s(&missing["content"][0]["text"]).contains("provide evidence"));

        sqlx::raw_sql(
            "INSERT INTO Comment(id,cardId,authorId,text,kind,updatedAt)
             SELECT 'proof','c',ownerId,'Verified','evidence',1 FROM DesktopProfile;
             INSERT INTO Checklist(id,cardId,title,position) VALUES('list','c','Definition of Done',0);
             INSERT INTO ChecklistItem(id,checklistId,text,position,done) VALUES('item','list','Check',0,0);",
        )
        .execute(db)
        .await?;
        // A different Done column is still gated, even from Done with rules disabled.
        sqlx::query("UPDATE Board SET workflow=?")
            .bind(json!({"schemaVersion":1,"enabled":false,"doneColumnIds":[source,done],"transitions":[]}).to_string())
            .execute(db)
            .await?;
        let unchecked = get(&ctx, &args).await.unwrap();
        let card = &unchecked["structuredContent"]["card"];
        assert_eq!(card["allowedToColumnIds"], json!([working]));
        assert_eq!(card["targets"][1]["code"], "definition_of_done");
        assert!(rows(&card["targets"])
            .iter()
            .all(|t| &t["columnId"] != source));

        sqlx::query("UPDATE ChecklistItem SET done=1 WHERE id='item'")
            .execute(db)
            .await?;
        let ready = get(&ctx, &args).await.unwrap();
        assert_eq!(
            ready["structuredContent"]["card"]["allowedToColumnIds"],
            json!([working, done])
        );
        sqlx::query("UPDATE Comment SET deletedAt=2 WHERE id='proof'")
            .execute(db)
            .await?;
        let deleted = get(&ctx, &args).await.unwrap();
        assert_eq!(
            deleted["structuredContent"]["card"]["allowedToColumnIds"],
            json!([working])
        );
        drop(ctx);
        site.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn owner_role_does_not_override_a_worker_or_a_paused_key(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let site = Site::new(dir.path()).await;
        let ctx = worker(&site).await;
        let db = &site.profile.pool;
        sqlx::query("INSERT INTO Card(id,columnId,title,position,updatedAt,acceptanceCriteria,definitionOfDone)
           SELECT 'c',id,'Test',0,1,'[]','[]' FROM [Column] WHERE position=0").execute(db).await?;
        let args = json!({"boardId":site.board,"cardId":"c"});
        let reply = get(&ctx, &args).await.unwrap();
        let data = &reply["structuredContent"];
        assert_eq!(data["card"]["role"], "ADMIN");
        assert_eq!(
            data["card"]["allowedToColumnIds"],
            json!([data["columns"][1]["id"]])
        );
        assert_eq!(data["card"]["targets"][1]["code"], "scope_denied");
        sqlx::query("UPDATE ApiToken SET scopePreset='reviewer'")
            .execute(db)
            .await?;
        let reply = get(&ctx, &args).await.unwrap();
        assert_eq!(
            reply["structuredContent"]["card"]["targets"][1]["allowed"],
            true
        );
        sqlx::query("UPDATE ApiToken SET individualPausedAt=4")
            .execute(db)
            .await?;
        let reply = get(&ctx, &args).await.unwrap();
        assert_eq!(
            reply["structuredContent"]["card"]["allowedToColumnIds"],
            json!([])
        );
        drop(ctx);
        site.close().await;
        Ok(())
    }
}
