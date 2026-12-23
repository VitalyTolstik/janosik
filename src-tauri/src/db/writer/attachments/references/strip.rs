use crate::db::writer::input::trim;
use regex::Regex;

pub(super) fn pattern(id: &str) -> Result<Regex, regex::Error> {
    let escaped = regex::escape(id);
    // ECMAScript whitespace includes BOM and excludes U+0085.
    let part = r#"[^\x09-\x0d\p{Z}\u{feff}()<>"']*"#;
    let url =
        format!(r"(?:https?://{part})?(?:/api/v1)?/attachments/{escaped}/content(?:\?{part})?");
    Regex::new(&format!(
        r"::(?:image|video|audio)\{{[^}}]*{url}[^}}]*\}}|!?\[[^\]]*\]\({url}\)|{url}"
    ))
}
#[cfg(test)]
fn strip(text: &str, id: &str) -> String {
    apply(text, id, &pattern(id).unwrap())
}

/// Keep the same line-local cleanup as stripAttachmentReference in the
/// command writer. Unrelated hard breaks, tabs and blank lines are content.
pub(super) fn apply(text: &str, id: &str, token: &Regex) -> String {
    if !text.contains(id) {
        return text.to_owned();
    }

    let lines: Vec<_> = text.split('\n').collect();
    let mut skip_blank = None;
    let mut result = String::with_capacity(text.len());
    let mut first = true;
    for (index, &line) in lines.iter().enumerate() {
        let next = line.contains(id).then(|| strip_line(line, token));
        if next.as_deref().is_some_and(|s| trim(s).is_empty()) {
            // Adjacency is based on the original lines. A removed reference
            // never becomes a blank neighbor of another removed reference.
            if index > 0
                && trim(lines[index - 1]).is_empty()
                && lines.get(index + 1).is_some_and(|s| trim(s).is_empty())
            {
                skip_blank = Some(index + 1);
            }
            continue;
        }
        if skip_blank == Some(index) {
            continue;
        }
        if !first {
            result.push('\n');
        }
        first = false;
        result.push_str(next.as_deref().unwrap_or(line));
    }
    result
}

fn strip_line(line: &str, token: &Regex) -> String {
    let mut next = String::with_capacity(line.len());
    let mut cursor = 0;
    for found in token.find_iter(line) {
        let before = &line[cursor..found.start()];
        let after = &line[found.end()..];
        let left = before.trim_end_matches([' ', '\t']);
        let right = after.trim_start_matches([' ', '\t']);
        cursor = found.end();
        if left != before && right != after {
            if left.is_empty() {
                next.push_str(before);
            } else {
                next.push_str(left);
                next.push(' ');
            }
            cursor = line.len() - right.len();
        } else if left != before && after.is_empty() {
            next.push_str(left);
        } else if before.is_empty() && right != after {
            cursor = line.len() - right.len();
        } else {
            next.push_str(before);
        }
    }
    next.push_str(&line[cursor..]);
    if cursor == line.len() {
        next.truncate(next.trim_end_matches([' ', '\t']).len());
    }
    next
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_all_embeds_and_links_but_keeps_other_ids_and_markdown() {
        let url = "/api/v1/attachments/a/content";
        let keep = "![kept](/api/v1/attachments/a2/content)";
        let code =
            "\n\n```text\n  keep   indentation\tand tabs\n```\n\nhard break  \nnext line\n\n";
        let body = format!("Before\n\n![doomed]({url})\n\nBare {url} end{code}{keep}");
        assert_eq!(strip(&body, "a"), format!("Before\n\nBare end{code}{keep}"));
        for tag in ["image", "video", "audio"] {
            let body = format!(
                "До\n\n::{tag}{{alt='📷' src=\"https://files.invalid{url}?v=2\"}}\n\nПосле"
            );
            assert_eq!(strip(&body, "a"), "До\n\nПосле");
        }
        let body = format!(
            "[PDF](http://files.invalid{url}) \tИмя ✨  /attachments/a/content?inline=1\t{keep}"
        );
        assert_eq!(strip(&body, "a"), format!("Имя ✨ {keep}"));
    }

    #[test]
    fn repairs_only_horizontal_space_at_the_removed_boundary() {
        let url = "/attachments/a/content";
        for (body, expected) in [
            (format!("\t   {url}  \tindent  "), "\t   indent  "),
            (format!("α\t{url} {url}  β"), "α β"),
            (format!("start   {url}\t "), "start"),
            (format!("{url}\ta\t\tb\n"), "a\t\tb\n"),
            (format!("先{url}後"), "先後"),
            (format!("one\n\n\n{url}\n\n\ntwo"), "one\n\n\n\ntwo"),
            (format!("one\n\n{url}\n{url}\n\ntwo"), "one\n\n\ntwo"),
            (format!("a\r\n\t{url}\r\nb"), "a\r\nb"),
            (format!("\u{feff}{url}\nkeep  "), "keep  "),
        ] {
            assert_eq!(strip(&body, "a"), expected);
        }
    }

    #[test]
    fn id_is_literal_even_when_it_contains_regex_metacharacters() {
        let body = "A [x](/attachments/a.+[1]/content) /attachments/abc1/content";
        assert_eq!(strip(body, "a.+[1]"), "A /attachments/abc1/content");
        assert_eq!(strip(body, "missing"), body);
    }
}
