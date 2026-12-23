use super::commands::{entity_id, fields, stable_key};
use super::*;

fn card_guard(card: &str, context: &Value) -> Reply {
    let key = format!("card:{card}");
    let version = context["versions"][&key]
        .as_i64()
        .ok_or_else(|| error("invalid_response", "Missing card version."))?;
    Ok(json!({(key): version}))
}

fn has_contract(card: &Value) -> Result<bool, Value> {
    let list = card["checklists"].as_array().and_then(|lists| {
        lists.iter().find(|list| {
            list["title"]
                .as_str()
                .is_some_and(|title| trim(title).eq_ignore_ascii_case("definition of done"))
        })
    });
    let unchecked = list
        .and_then(|list| list["items"].as_array())
        .map_or(0, |items| {
            items.iter().filter(|item| item["done"] != true).count()
        });
    if unchecked > 0 {
        let card_id = string(card, "id")?;
        return Err(invalid(format!("Error: card {card_id}'s Definition of Done still has {unchecked} unchecked item(s). Tick them with janosik_set_checklist_item_done before moving the card to Done.")));
    }
    Ok(list.is_some()
        || card["definitionOfDone"]
            .as_array()
            .is_some_and(|items| !items.is_empty()))
}

impl Board<'_> {
    pub(super) async fn claim(&self, release: bool, key: &str) -> Reply {
        let card = path_id(self.args, "cardId")?;
        let duration = self.args["leaseMs"]
            .as_u64()
            .unwrap_or(900_000)
            .clamp(60_000, 86_400_000);
        let mut until = commands::now() + duration;
        // A board pin must remain a board pin. Otherwise pin just the card,
        // letting the writer arbitrate token and session ownership atomically.
        let receipt = if self.args.get("expectedVersion").is_some() {
            let mut action =
                json!({"type":"CLAIM_CARD", "cardId":card, "claimedBy":null, "leaseUntil":null});
            if !release {
                action["claimedBy"] = json!(self.ctx.principal.actor().user_id);
                action["leaseUntil"] = json!(until);
            }
            self.command(action, Some(key), None).await?
        } else {
            let guard = card_guard(card, &self.context(card).await?)?;
            let mut body = json!({"commandId":key,"ifMatchVersions":guard});
            if release {
                body["release"] = json!(true);
            } else {
                body["leaseMs"] = json!(duration);
            }
            let receipt = self
                .ctx
                .send(
                    Method::POST,
                    &format!("/boards/{}/cards/{card}/claim", self.board),
                    body,
                    None,
                )
                .await?;
            until = receipt["leaseUntil"].as_u64().unwrap_or(until);
            receipt
        };
        let text = if release {
            format!("Released card {card}.")
        } else {
            format!("Claimed card {card} until {}.", dates::iso(until as i64)?)
        };
        Ok(success(text, fields(&receipt, "CLAIM_CARD")?))
    }

    pub(super) async fn create_card(&self) -> Reply {
        let a = self.args;
        let command = a["commandId"].as_str();
        let card = a["cardId"].as_str();
        let title = string(a, "title")?;
        let new_id = entity_id(
            card.or_else(|| self.approved_rows[0]["action"]["newCardId"].as_str()),
            command,
            "create",
        );
        let anchor = command.or(card);
        let create_key = command
            .map(str::to_owned)
            .or_else(|| card.map(|v| stable_key(v, "create")));
        let mut add = select(a, &["columnId", "title", "labelIds", "epicId"]);
        add["type"] = json!("ADD_CARD");
        add["newCardId"] = json!(new_id);
        if let Some(position) = a.get("position") {
            add["atIndex"] = position.clone();
        }

        // Every child has its own repeatable key. Validate the date before
        // submitting anything, then commit all fields or none of them.
        let first = create_key
            .as_deref()
            .or_else(|| self.approved_rows[0]["commandId"].as_str());
        let mut rows = vec![self.row(add, first)];
        for (field, operation, suffix) in [
            ("description", "UPDATE_CARD", "description"),
            ("priority", "SET_CARD_PRIORITY", "priority"),
            ("assigneeId", "SET_CARD_ASSIGN", "assignee"),
            ("dueDate", "SET_CARD_DUE_DATE", "dueDate"),
        ] {
            if let Some(value) = a.get(field) {
                let mut action = json!({"type":operation,"cardId":new_id});
                action[field] = if field == "dueDate" {
                    json!(dates::parse(string(a, field)?)?)
                } else {
                    value.clone()
                };
                let key = anchor.map(|v| stable_key(v, suffix));
                let command = key
                    .as_deref()
                    .or_else(|| self.approved_rows[rows.len()]["commandId"].as_str());
                rows.push(self.row(action, command));
            }
        }
        let receipt = self.batch(rows, None).await?;
        let mut data = fields(&receipt, "ADD_CARD")?;
        data["resourceId"] = json!(new_id);
        let suffix = if let Some(key) = receipt["results"][0]["issueKeys"][&new_id].as_str() {
            data["issueKey"] = json!(key);
            format!(" ({key})")
        } else {
            String::new()
        };
        Ok(success(
            format!("Created card \"{title}\" — `{new_id}`{suffix}."),
            data,
        ))
    }

    pub(super) async fn duplicate_card(&self) -> Reply {
        let a = self.args;
        let card = string(a, "cardId")?;
        let key = a["idempotencyKey"].as_str();
        let new_id = entity_id(
            a["newCardId"]
                .as_str()
                .or_else(|| self.approved_rows[0]["action"]["newCardId"].as_str()),
            key.or(a["commandId"].as_str()),
            "duplicate",
        );
        let mut action = select(a, &["cardId"]);
        trimmed_title(a, &mut action)?;
        action["type"] = json!("DUPLICATE_CARD");
        action["newCardId"] = json!(new_id);
        let key = key.map(|key| stable_key(key, "duplicate"));
        let receipt = self.command(action, key.as_deref(), None).await?;
        let mut data = fields(&receipt, "DUPLICATE_CARD")?;
        data["resourceId"] = json!(new_id);
        Ok(success(
            format!("Duplicated card {card} — `{new_id}`."),
            data,
        ))
    }

    pub(super) async fn unarchive(&self) -> Reply {
        let a = self.args;
        let card = string(a, "cardId")?;
        let mut action = json!({"type":"UNARCHIVE_CARD","cardId":card});
        if let Some(position) = a.get("position") {
            action["index"] = position.clone();
        }
        if let Some(column) = a.get("columnId") {
            action["columnId"] = column.clone();
        } else {
            let view = self.summary().await?;
            let configured = &view["board"]["workflow"]["initialColumnId"];
            let columns = view["columns"]
                .as_array()
                .ok_or_else(|| invalid("Missing columns."))?;
            let column = columns
                .iter()
                .find(|column| &column["id"] == configured)
                .or_else(|| columns.first())
                .ok_or_else(|| invalid("No live column to unarchive into."))?;
            action["columnId"] = column["id"].clone();
        }
        let receipt = self.command(action, None, None).await?;
        Ok(success(
            format!("Unarchived card {card}."),
            fields(&receipt, "UNARCHIVE_CARD")?,
        ))
    }

    async fn check_destination(&self, card: &str, context: &Value) -> Result<(), Value> {
        let destination = self.args["toColumnId"]
            .as_str()
            .or(context["columnId"].as_str())
            .ok_or_else(|| {
                invalid(format!(
                    "Error: card {card} is archived and cannot be moved."
                ))
            })?;
        if !context["columns"]
            .as_array()
            .is_some_and(|cols| cols.iter().any(|c| c["id"] == destination))
        {
            return Err(invalid(format!("Error: column {destination} is not on board {}. Re-read the board with janosik_get_board for current ids.", self.board)));
        }
        if context["columnId"] != destination
            && context["doneColumnIds"]
                .as_array()
                .is_some_and(|done| done.iter().any(|v| v == destination))
            && has_contract(&context["card"])?
        {
            let evidence = self
                .ctx
                .get(&format!(
                    "/cards/{}/comments?kind=evidence&limit=1",
                    id(card)?
                ))
                .await?;
            if evidence["items"].as_array().is_none_or(Vec::is_empty) {
                return Err(invalid(format!("Error: card {card} has no evidence comment. Post one with janosik_add_comment (kind=\"evidence\") before moving the card to Done.")));
            }
        }
        Ok(())
    }

    pub(super) async fn intent(&self, name: &str, key: &str) -> Reply {
        let a = self.args;
        let card = path_id(a, "cardId")?;
        let context = self.context(card).await?;
        if let Some(expected) = a["expectedDescription"].as_str() {
            if context["card"]["description"].as_str().unwrap_or("") != expected {
                return Err(invalid(format!("Error: card {card}'s description changed since you read it. Re-read it with janosik_get_card, merge, and retry.")));
            }
        }
        if name == "update_card" && a.get("epicId").is_some() {
            return self.update_membership(card, &context, key).await;
        }
        let path = format!("/boards/{}/cards/{card}", self.board);
        let moving = name == "move_card";
        let (method, path, mut body) = if moving {
            self.check_destination(card, &context).await?;
            (
                Method::POST,
                format!("{path}/move"),
                select(a, &["toColumnId", "position"]),
            )
        } else {
            if a.get("title").is_none() && a.get("description").is_none() {
                return Err(invalid("Supply at least one card field to update."));
            }
            (
                Method::PATCH,
                path,
                select(a, &["title", "description", "expectedDescription"]),
            )
        };
        body["commandId"] = json!(key);
        body["ifMatchVersions"] = card_guard(card, &context)?;
        self.pin(&mut body, None);
        let receipt = self.ctx.send(method, &path, body, None).await?;
        let (message, action) = if moving {
            let title = string(&receipt, "columnTitle")?;
            let index = &receipt["toIndex"];
            (
                format!("Moved card {card} to {title} at position {index}."),
                "MOVE_CARD",
            )
        } else {
            (format!("Updated card {card}."), "UPDATE_CARD")
        };
        Ok(success(message, fields(&receipt, action)?))
    }

    async fn update_membership(&self, card: &str, context: &Value, key: &str) -> Reply {
        let a = self.args;
        let mut rows = Vec::new();
        if a.get("title").is_some() || a.get("description").is_some() {
            let mut action = select(a, &["cardId", "title", "description"]);
            action["type"] = json!("UPDATE_CARD");
            rows.push(self.row(action, Some(key)));
        }
        let membership = stable_key(key, "membership");
        rows.push(self.row(
            json!({"type":"SET_CARD_EPIC","cardId":card,"epicId":a["epicId"]}),
            Some(&membership),
        ));
        // A mixed text/epic batch has no expectedDescription field. Pin the
        // exact card version used for that comparison, even if the caller
        // separately supplied a board-wide expectedVersion.
        rows[0]["ifMatchVersions"] = card_guard(card, context)?;
        let receipt = self.batch(rows, None).await?;
        Ok(success(
            format!("Updated card {card}."),
            fields(&receipt, "SET_CARD_EPIC")?,
        ))
    }
}
