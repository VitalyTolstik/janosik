//! Match shared/src/mentions.ts. Only explicit Markdown mentions can notify
//! the owner. Examples in code and mention-shaped pieces of URLs stay text.
use regex::Regex;
use std::{collections::HashSet, sync::LazyLock};

static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[@[^\]\n]{1,120}\]\((https://janosik\.invalid/mention/([A-Za-z0-9_-]{1,128}))\)")
        .unwrap()
});
static URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i:https?)://[^\s<>"'`)\]]+"#).unwrap());

fn mask(chars: &mut [char]) {
    for ch in chars.iter_mut().filter(|ch| **ch != '\n') {
        *ch = ' ';
    }
}

fn hide_html(chars: &mut [char]) {
    let mut offset = 0;
    while let Some(found) = chars[offset..]
        .windows(4)
        .position(|s| s == ['<', '!', '-', '-'])
    {
        let start = offset + found;
        let Some(close) = chars[start + 4..]
            .windows(3)
            .position(|s| s == ['-', '-', '>'])
        else {
            break;
        };
        offset = start + 4 + close + 3;
        mask(&mut chars[start..offset]);
    }
}

fn quoted(mut line: &[char]) -> (usize, &[char]) {
    let mut depth = 0;
    loop {
        let indent = line.iter().take(3).take_while(|c| **c == ' ').count();
        line = &line[indent..];
        if depth == 64 || line.first() != Some(&'>') {
            return (depth, line);
        }
        depth += 1;
        line = &line[1..];
        line = line.strip_prefix(&[' ']).unwrap_or(line);
    }
}

fn hide_blocks(chars: &mut [char]) {
    let mut fence: Option<(char, usize, usize)> = None;
    for line in chars.split_mut(|c| *c == '\n') {
        let (depth, content) = quoted(line);
        let marker = content.first().copied().unwrap_or(' ');
        let length = content.iter().take_while(|c| **c == marker).count();
        let rest = &content[length..];
        if let Some((ch, n, d)) = fence {
            if depth >= d {
                if depth == d
                    && marker == ch
                    && length >= n
                    && rest.iter().all(|c| c.is_whitespace())
                {
                    fence = None;
                }
                mask(line);
                continue;
            }
            fence = None;
        }
        if length >= 3 && (marker == '~' || (marker == '`' && !rest.contains(&'`'))) {
            fence = Some((marker, length, depth));
            mask(line);
        }
    }
}

fn hide_inline(chars: &mut [char]) {
    let mut ticks = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '`' {
            let n = chars[i..].iter().take_while(|c| **c == '`').count();
            ticks.push((i, n));
            i += n;
        } else {
            i += 1;
        }
    }
    let mut runs = ticks.iter().copied().peekable();
    while let Some((start, n)) = runs.next() {
        if let Some((end, _)) = runs.clone().find(|(_, len)| *len == n) {
            mask(&mut chars[start..end + n]);
            while runs.next_if(|(at, _)| *at <= end).is_some() {}
        }
    }
    let mut i = 0;
    while i + 1 < chars.len() {
        if chars[i] == '\\' && chars[i + 1].is_ascii_punctuation() {
            mask(&mut chars[i..i + 2]);
            i += 2;
        } else {
            i += 1;
        }
    }
}

pub(in crate::db::writer) fn mask_markdown(chars: &mut [char]) {
    hide_html(chars);
    hide_blocks(chars);
    hide_inline(chars);
}

pub(crate) fn mentions(text: &str) -> Vec<String> {
    if !text.contains("https://janosik.invalid/mention/") {
        return vec![];
    }
    // JavaScript measures the label cap in UTF-16 code units. Surrogates
    // are inert here because only the ASCII ID, never the label, is read.
    let mut chars: Vec<_> = text
        .encode_utf16()
        .map(|c| char::from_u32(u32::from(c)).unwrap_or('\u{fffd}'))
        .collect();
    mask_markdown(&mut chars);
    let visible: String = chars.into_iter().collect();
    let mut urls = URL.find_iter(&visible).peekable();
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for token in TOKEN.captures_iter(&visible) {
        let whole = token.get(0).unwrap();
        let dest = token.get(1).unwrap();
        while urls.next_if(|url| url.end() <= whole.start()).is_some() {}
        if urls
            .peek()
            .is_some_and(|url| url.start() < whole.end() && url.range() != dest.range())
        {
            continue;
        }
        let id = token.get(2).unwrap().as_str();
        if seen.insert(id) {
            ids.push(id.to_owned());
        }
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;
    const A: &str = "[@Alice](https://janosik.invalid/mention/id-1)";
    const B: &str = "[@Bob](https://janosik.invalid/mention/id_2)";
    #[test]
    fn only_explicit_visible_mentions_count() {
        assert_eq!(mentions(&format!("{B} {A} {B}")), ["id_2", "id-1"]);
        for text in [
            format!("\\{A} @Alice"),
            format!("<!--{A}-->"),
            format!("``x ` {A} ``"),
            format!("https://example.invalid/a{A}"),
            format!("   ~~~\n{A}\n~~~~"),
            format!("> > ```md\n> > {B}\n> > ```"),
            format!("> ~~~\n> code\n~~~\n{B}"),
            format!("[@{}](https://janosik.invalid/mention/a)", "😀".repeat(61)),
        ] {
            assert_eq!(mentions(&text), Vec::<String>::new(), "{text}");
        }
        assert_eq!(mentions(&format!("> ~~~\n> {A}\n{B}")), ["id_2"]);
        assert_eq!(mentions(&format!("` unmatched {A}")), ["id-1"]);
        assert_eq!(
            mentions(&format!(
                "[@{}](https://janosik.invalid/mention/a)",
                "😀".repeat(60)
            )),
            ["a"]
        );
    }
}
