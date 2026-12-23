//! Resolve positions and link identities against one pinned snapshot. The
//! summary carries every ordered card id even with a one-card preview.
use super::commands::fields;
use super::*;

fn column_action(name: &str, args: &Value, snapshot: &Value) -> Result<(Value, String), Value> {
    let column = string(args, "columnId")?;
    let columns = snapshot["columns"]
        .as_array()
        .ok_or_else(|| invalid("Missing board columns."))?;
    let index = columns
        .iter()
        .position(|row| row["id"] == column)
        .ok_or_else(|| {
            error(
                "not_found",
                format!("Error: column {column} is not on this board."),
            )
        })?;
    if name == "move_column" {
        let target = args["position"]
            .as_u64()
            .ok_or_else(|| invalid("Expected position."))?
            .min((columns.len() - 1) as u64);
        return Ok((
            json!({"type":"MOVE_COLUMN","columnId":column,"fromIndex":index,"toIndex":target}),
            format!("Moved column {column} to position {target}."),
        ));
    }
    let source = &columns[index];
    let title = string(source, "title")?;
    let ids = source["cardIds"]
        .as_array()
        .ok_or_else(|| invalid("Missing card order."))?;
    let new_column = cuid2::create_id();
    let new_cards: Vec<_> = ids.iter().map(|_| cuid2::create_id()).collect();
    let mut action = json!({"type":"DUPLICATE_COLUMN","columnId":column,
        "newColumnId":new_column,"newCardIds":new_cards});
    trimmed_title(args, &mut action)?;
    Ok((
        action,
        format!(
            "Duplicated column \"{title}\" ({} card(s)) — `{new_column}`.",
            ids.len()
        ),
    ))
}

fn remove_link(args: &Value, snapshot: &Value) -> Result<(Value, String), Value> {
    let card = string(args, "cardId")?;
    let target = string(args, "targetCardId")?;
    let found = snapshot["card"]["links"]
        .as_array()
        .and_then(|links| {
            links.iter().find(|row| {
                row["targetCardId"] == target
                    && args.get("linkType").is_none_or(|kind| kind == &row["type"])
            })
        })
        .ok_or_else(|| {
            invalid(format!(
                "Error: no link from {card} to {target} was found on the board."
            ))
        })?;
    let kind = string(found, "type")?;
    Ok((
        json!({"type":"REMOVE_CARD_LINK","cardId":card,"linkId":found["id"],
        "targetCardId":target,"linkType":kind}),
        format!("Removed the {kind} link to {target}."),
    ))
}

impl Board<'_> {
    pub(super) async fn placement(&self, name: &str, key: &str) -> Reply {
        let (snapshot, build) = if name == "remove_card_link" {
            let snapshot = self.context(path_id(self.args, "cardId")?).await?;
            let result = remove_link(self.args, &snapshot)?;
            (snapshot, result)
        } else {
            let snapshot = self.summary().await?;
            let result = column_action(name, self.args, &snapshot)?;
            (snapshot, result)
        };
        let seq = snapshot["seq"]
            .as_i64()
            .ok_or_else(|| invalid("Missing board sequence."))?;
        let (action, text) = build;
        let kind = string(&action, "type")?.to_owned();
        let receipt = self.command(action, Some(key), Some(seq)).await?;
        Ok(success(text, fields(&receipt, &kind)?))
    }
}
