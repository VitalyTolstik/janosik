use super::commands::{entity_id, fields, stable_key};
use super::*;

fn patch(args: &Value) -> Reply {
    let mut patch = select(args, &["description", "ownerId", "startDate", "dueDate"]);
    trimmed_title(args, &mut patch)?;
    for key in ["startDate", "dueDate"] {
        if let Some(text) = args[key].as_str() {
            patch[key] = json!(dates::parse(text)?);
        }
    }
    Ok(patch)
}

impl Board<'_> {
    pub(super) async fn create_epic(&self) -> Reply {
        let a = self.args;
        let seed = a["epicId"].as_str();
        let epic_id = entity_id(seed, a["commandId"].as_str(), "epic");
        let key = seed.map(|seed| stable_key(seed, "create-epic"));
        let title = trim(string(a, "title")?);
        let mut epic = patch(a)?;
        epic["id"] = json!(epic_id);
        epic["color"] = json!("rose");
        epic["status"] = json!("active");
        epic["position"] = json!(0);
        epic["createdAt"] = json!(0);
        epic["updatedAt"] = json!(0);
        let receipt = self
            .command(json!({"type":"ADD_EPIC","epic":epic}), key.as_deref(), None)
            .await?;
        let mut data = fields(&receipt, "ADD_EPIC")?;
        data["resourceId"] = json!(epic_id);
        let suffix = if let Some(number) = receipt["epicIssueNumbers"][&epic_id].as_i64() {
            data["issueKey"] = json!(format!("EP-{number}"));
            format!(" (EP-{number})")
        } else {
            String::new()
        };
        Ok(respond(
            a,
            data,
            format!("Created epic \"{title}\" — `{epic_id}`{suffix}."),
        ))
    }

    pub(super) async fn update_epic(&self) -> Reply {
        let a = self.args;
        let epic = string(a, "epicId")?;
        let mut action = patch(a)?;
        let mut rows = Vec::new();
        if action.as_object().is_some_and(|map| !map.is_empty()) {
            action["type"] = json!("UPDATE_EPIC");
            action["epicId"] = json!(epic);
            rows.push(self.row(action, None));
        }
        if let Some(status) = a.get("status") {
            rows.push(self.row(
                json!({"type":"SET_EPIC_STATUS","epicId":epic,"status":status}),
                None,
            ));
        }
        if rows.is_empty() {
            return Err(invalid("Supply at least one epic field to update."));
        }
        let receipt = self.batch(rows, None).await?;
        Ok(success(
            format!("Updated epic {epic}."),
            fields(&receipt, "UPDATE_EPIC")?,
        ))
    }
}
