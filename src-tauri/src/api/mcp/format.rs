use serde_json::{json, Value};
use time::OffsetDateTime;

const LIMIT: usize = 25_000;

pub(super) fn fits(data: &Value, markdown: &str) -> bool {
    markdown.encode_utf16().count() <= LIMIT
        && serde_json::to_string_pretty(data).is_ok_and(|s| s.encode_utf16().count() <= LIMIT)
}

fn cap(text: String) -> String {
    if text.len() <= LIMIT || text.encode_utf16().count() <= LIMIT {
        return text;
    }
    let mut left = LIMIT;
    let mut result: String = text
        .chars()
        .take_while(|c| {
            if let Some(n) = left.checked_sub(c.len_utf16()) {
                left = n;
                true
            } else {
                false
            }
        })
        .collect();
    result.push_str("\n\n… response truncated at 25000 characters. Narrow the query (fewer cards, a smaller page) to see the rest.");
    result
}

fn text(message: String) -> Value {
    json!({"content":[{"type":"text","text":message}]})
}

pub(super) fn success(message: impl Into<String>, mut fields: Value) -> Value {
    let mut reply = text(cap(message.into()));
    fields["ok"] = json!(true);
    reply["structuredContent"] = fields;
    reply
}

pub(super) fn error(code: &str, message: impl Into<String>) -> Value {
    let mut reply = text(cap(message.into()));
    reply["isError"] = json!(true);
    reply["structuredContent"] = json!({"ok":false,"code":code,"retryable":false});
    reply
}

pub(super) fn respond(args: &Value, data: Value, markdown: impl Into<String>) -> Value {
    let pretty = serde_json::to_string_pretty(&data).expect("serializable tool result");
    let len = pretty.encode_utf16().count();
    let wants_json = args["response_format"] == "json";
    if wants_json && len > LIMIT {
        let mut reply=error("payload_too_large",format!("Error: the JSON response would be {len} characters, over the {LIMIT}-character limit. Narrow the query (fewer cards, a smaller page)."));
        reply["structuredContent"]["limit"] = json!(LIMIT);
        return reply;
    }
    let mut reply = text(if wants_json {
        pretty
    } else {
        cap(markdown.into())
    });
    if len <= LIMIT {
        reply["structuredContent"] = data;
    }
    reply
}

pub(super) fn stamp(ts: &Value) -> String {
    let Some(t) = ts
        .as_i64()
        .and_then(|ms| OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000).ok())
    else {
        return "—".into();
    };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        t.year(),
        t.month() as u8,
        t.day(),
        t.hour(),
        t.minute()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn large_results_never_ship_partial_json_or_split_unicode() {
        let long = "🍎".repeat(12_501);
        let data = json!({"text": long});
        let reply = respond(&json!({"response_format":"json"}), data.clone(), "");
        assert_eq!(reply["structuredContent"]["code"], "payload_too_large");
        assert_eq!(reply["isError"], true);
        let reply = respond(&json!({}), data, long);
        assert!(reply.get("structuredContent").is_none());
        let shown = reply["content"][0]["text"].as_str().unwrap();
        assert_eq!(shown.chars().take_while(|c| *c == '🍎').count(), 12500);
        assert!(shown.contains("truncated at 25000"));
    }
}
