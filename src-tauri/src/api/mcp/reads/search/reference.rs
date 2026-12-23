use super::*;
use tauri::Url;

/// A board link identifies local resources. Discard its origin, including
/// when it came from a different installation or an /app deployment.
pub(in crate::api::mcp::reads) fn parse(text: &str, kind: &str) -> Result<Option<Value>, Value> {
    let text = text.trim();
    let url = if text.starts_with('/') && !text.starts_with("//") {
        Url::parse(&format!("http://janosik.invalid{text}"))
    } else if text.split_once("://").is_some_and(|(scheme, _)| {
        scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http")
    }) {
        Url::parse(text)
    } else {
        return Ok(None);
    };
    let Ok(url) = url else { return Ok(None) };
    let path = url.path().strip_suffix('/').unwrap_or(url.path());
    let Some((_, segment)) = path.rsplit_once("/board/") else {
        return Ok(None);
    };
    if segment.is_empty() || segment.contains('/') {
        return Ok(None);
    }
    // Decode the single path component with the same percent decoder as
    // the query. Reject separators instead of treating them as form data.
    if segment.contains(['&', '=', '+']) {
        return Err(error("validation_failed", "Invalid board id."));
    }
    let (board, _) = form_urlencoded::parse(segment.as_bytes())
        .next()
        .ok_or_else(|| error("validation_failed", "Invalid board id."))?;
    let mut result = json!({"boardId":id(&board)?});
    let key = format!("{kind}Key");
    let mut targets = url.query_pairs().filter(|(field, _)| {
        field.as_ref() == kind
            || field.as_ref() == key.as_str()
            || (kind == "card" && field.as_ref() == "cardId")
    });
    if let Some((field, target)) = targets.next() {
        if targets.next().is_some() {
            return Err(error(
                "validation_failed",
                "The link names more than one target. Use a link containing a single ID or key.",
            ));
        }
        let name = if field == kind || field == "cardId" {
            format!("{kind}Id")
        } else {
            key.clone()
        };
        result[name] = json!(id(&target)?);
    }
    Ok(Some(result))
}
