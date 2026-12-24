//! Only generated leaf names cross the boundary between SQLite and disk.
//! Callers must authorize a live attachment before opening its bytes.
mod files;
pub(crate) mod inspect;
#[cfg(test)]
mod tests;
mod video;

#[cfg(test)]
pub(crate) use files::collect_orphans;
pub(crate) use files::{maintain_uploads, open_content, scratch, thumbnail_missing, Published};
pub(crate) use video::open_video;
pub(crate) const MAX_BYTES: u64 = 25 * 1024 * 1024;

/// A display name is never a storage key. Keep it safe for the user agent's
/// save dialog even if it came from an imported backup or a legacy client.
pub(crate) fn display_name(raw: &str, mime: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let clean:String=base.chars()
        .filter(|c|!c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{200e}'|'\u{200f}'))
        .map(|c|if matches!(c,':'|'*'|'?'|'"'|'<'|'>'|'|'){'_'}else{c}).collect();
    let clean = clean.trim_matches([' ', '.']);
    let ext = inspect::extension(mime).unwrap_or("bin");
    let (stem, old) = clean.rsplit_once('.').unwrap_or((clean, ""));
    let alt = old.to_ascii_lowercase();
    let suffix = match (mime, alt.as_str()) {
        ("image/jpeg", "jpeg")
        | ("text/plain", "md" | "log" | "csv" | "tsv")
        | ("application/zip", "docx" | "pptx" | "xlsx") => &alt,
        _ => ext,
    };
    let mut name = String::new();
    let mut len = 0;
    for c in stem.chars() {
        len += c.len_utf16();
        if len + 1 + suffix.len() > 200 || name.len() + c.len_utf8() + 1 + suffix.len() > 240 {
            break;
        }
        name.push(c);
    }
    let head = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    if head.is_empty()
        || matches!(
            &*head,
            "CON" | "AUX" | "PRN" | "NUL" | "CLOCK$" | "CONIN$" | "CONOUT$"
        )
        || head
            .strip_prefix("COM")
            .or_else(|| head.strip_prefix("LPT"))
            .is_some_and(|s| s.chars().count() == 1 && s.chars().all(char::is_numeric))
    {
        name.insert_str(0, "file");
    }
    format!("{}.{suffix}", name.trim_end_matches([' ', '.']))
}
