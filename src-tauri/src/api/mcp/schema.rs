//! Closed subset used by the checked-in MCP schemas. Unknown object keys
//! are rejected even when a client ignores tools/list. Only patterns from
//! the compiled SDK catalog can be evaluated.
use super::TOOLS;
use regex::Regex;
use serde_json::Value;
use std::{collections::BTreeMap, sync::LazyLock};

static PATTERNS: LazyLock<BTreeMap<&'static str, Regex>> = LazyLock::new(|| {
    let mut patterns = BTreeMap::new();
    for tool in &*TOOLS {
        visit(&tool["inputSchema"], &mut |rule| {
            if let Some(pattern) = rule["pattern"].as_str() {
                patterns.entry(pattern).or_insert_with(|| {
                    Regex::new(&pattern.replace(r"\d", "[0-9]")).expect("checked catalog pattern")
                });
            }
        });
    }
    patterns
});

fn visit<'a>(rule: &'a Value, f: &mut impl FnMut(&'a Value)) {
    f(rule);
    if let Some(fields) = rule["properties"].as_object() {
        for sub in fields.values() {
            visit(sub, f)
        }
    }
    for key in ["items", "propertyNames", "additionalProperties"] {
        if let Some(child) = rule.get(key) {
            visit(child, f);
        }
    }
    for mode in ["oneOf", "anyOf"] {
        if let Some(options) = rule[mode].as_array() {
            for sub in options {
                visit(sub, f);
            }
        }
    }
}

pub(super) fn validate(rule: &Value, value: &mut Value) -> bool {
    if rule.get("const").is_some_and(|c| c != value)
        || rule["enum"].as_array().is_some_and(|a| !a.contains(value))
    {
        return false;
    }
    for mode in ["oneOf", "anyOf"] {
        if let Some(options) = rule[mode].as_array() {
            let mut selected = None;
            for option in options {
                let mut candidate = value.clone();
                if validate(option, &mut candidate) {
                    if selected.is_some() {
                        return false;
                    }
                    selected = Some(candidate);
                    if mode == "anyOf" {
                        break;
                    }
                }
            }
            if let Some(candidate) = selected {
                *value = candidate;
                return true;
            }
            return false;
        }
    }
    match &rule["type"] {
        Value::Array(types) => types
            .iter()
            .any(|kind| matches_type(rule, value, kind.as_str())),
        kind => matches_type(rule, value, kind.as_str()),
    }
}

// The SDK exposes an open record only for plans. The REST validator remains
// authoritative for every operation. Never forward files or actor overrides.
fn plan_value(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().all(plan_value),
        Value::Object(map) => map.iter().all(|(key, child)| {
            !matches!(
                key.as_str(),
                "filePath"
                    | "outputPath"
                    | "actor"
                    | "actorId"
                    | "apiTokenId"
                    | "agentSessionId"
                    | "preimage"
                    | "inverse"
                    | "intentFingerprint"
            ) && plan_value(child)
        }),
        _ => true,
    }
}

fn matches_type(rule: &Value, value: &mut Value, kind: Option<&str>) -> bool {
    match kind {
        Some("object") => {
            if let Some(additional) = rule.get("additionalProperties") {
                if rule["propertyNames"]["type"] != "string" {
                    return false;
                }
                if additional.as_object().is_some_and(|o| o.is_empty()) {
                    return value.is_object() && plan_value(value);
                }
                return value
                    .as_object_mut()
                    .is_some_and(|obj| obj.values_mut().all(|v| validate(additional, v)));
            }
            let (Some(obj), Some(fields)) = (value.as_object_mut(), rule["properties"].as_object())
            else {
                return false;
            };
            if obj.keys().any(|key| !fields.contains_key(key)) {
                return false;
            }
            for (key, child) in fields {
                if let Some(found) = obj.get_mut(key) {
                    if !validate(child, found) {
                        return false;
                    }
                } else if let Some(default) = child.get("default") {
                    obj.insert(key.clone(), default.clone());
                }
            }
            rule["required"].as_array().is_none_or(|names| {
                names
                    .iter()
                    .all(|n| n.as_str().is_some_and(|k| obj.contains_key(k)))
            })
        }
        Some("string") => value.as_str().is_some_and(|s| {
            let len = s.encode_utf16().count() as u64;
            rule["minLength"].as_u64().is_none_or(|n| len >= n)
                && rule["maxLength"].as_u64().is_none_or(|n| len <= n)
                && rule["pattern"]
                    .as_str()
                    .is_none_or(|p| PATTERNS.get(p).is_some_and(|pattern| pattern.is_match(s)))
        }),
        Some("boolean") => value.is_boolean(),
        Some("number") => value.is_number() && rule.get("const") == Some(value),
        Some("integer") => {
            let Some(number) = value.as_f64() else {
                return false;
            };
            if number.fract() != 0.0
                || number.abs() > 9_007_199_254_740_991.0
                || rule["minimum"].as_f64().is_some_and(|min| number < min)
                || rule["exclusiveMinimum"]
                    .as_f64()
                    .is_some_and(|min| number <= min)
                || rule["maximum"].as_f64().is_some_and(|max| number > max)
            {
                return false;
            }
            *value = Value::from(number as i64);
            true
        }
        Some("null") => value.is_null(),
        Some("array") => value.as_array_mut().is_some_and(|a| {
            rule["minItems"]
                .as_u64()
                .is_none_or(|n| a.len() >= n as usize)
                && rule["maxItems"]
                    .as_u64()
                    .is_none_or(|n| a.len() <= n as usize)
                && a.iter_mut().all(|v| validate(&rule["items"], v))
        }),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::mcp::{agents, reads, writes};
    use serde_json::json;
    use std::collections::BTreeSet;

    #[test]
    fn sdk_catalog_matches_dispatch_and_supported_rules() {
        let mut names = BTreeSet::new();
        for tool in &*TOOLS {
            let name = tool["name"]
                .as_str()
                .unwrap()
                .strip_prefix("janosik_")
                .unwrap();
            assert!(names.insert(name));
            assert_eq!(
                tool["annotations"]["readOnlyHint"],
                reads::NAMES.contains(&name) || agents::READS.contains(&name),
                "{name}"
            );
            let schema = &tool["inputSchema"];
            assert_eq!(schema["type"], "object");
            visit(schema, &mut |part| {
                for key in part.as_object().unwrap().keys() {
                    assert!(
                        matches!(
                            key.as_str(),
                            "type"
                                | "properties"
                                | "$schema"
                                | "default"
                                | "description"
                                | "enum"
                                | "required"
                                | "pattern"
                                | "minimum"
                                | "exclusiveMinimum"
                                | "propertyNames"
                                | "additionalProperties"
                                | "minItems"
                                | "maximum"
                                | "minLength"
                                | "maxLength"
                                | "anyOf"
                                | "maxItems"
                                | "items"
                                | "oneOf"
                                | "const"
                                | "format"
                        ),
                        "{name}.{key}"
                    );
                }
                if let Some(fields) = part["properties"].as_object() {
                    assert!(!fields.contains_key("filePath") && !fields.contains_key("outputPath"));
                }
                if part.get("format").is_some() {
                    assert!(part["pattern"].is_string());
                }
                if let Some(default) = part.get("default") {
                    assert!(validate(part, &mut default.clone()));
                }
            });
        }
        let dispatch = reads::NAMES
            .iter()
            .chain(writes::NAMES)
            .chain(agents::READS)
            .chain(agents::WRITES)
            .copied()
            .collect::<BTreeSet<_>>();
        assert_eq!(names, dispatch);
        assert_eq!(
            names.len(),
            reads::NAMES.len() + writes::NAMES.len() + agents::READS.len() + agents::WRITES.len()
        );
        assert!(!PATTERNS.is_empty());
    }

    #[test]
    fn required_fields_numeric_limits_and_nested_file_paths_are_enforced() {
        let rule = |name: &str| &TOOLS.iter().find(|t| t["name"] == name).unwrap()["inputSchema"];
        let board = rule("janosik_get_board");
        let mut args = json!({"boardId":"board","limit":1.0});
        assert!(validate(board, &mut args));
        assert_eq!(args["limit"], 1);
        assert_eq!(args["detail"], "full");
        assert_eq!(args["response_format"], "markdown");
        for mut bad in [
            json!({}),
            json!({"boardId":".."}),
            json!({"boardId":"other/boards"}),
            json!({"boardId":"b","limit":101}),
            json!({"boardId":"b","limit":0.1}),
            json!({"boardId":"b","outputPath":"local"}),
        ] {
            assert!(!validate(board, &mut bad));
        }
        let cover = rule("janosik_set_card_cover");
        let mut nested = json!({"boardId":"b","cardId":"c","cover":{"type":"color","value":"red","filePath":"file"}});
        assert!(!validate(cover, &mut nested));
    }
}
