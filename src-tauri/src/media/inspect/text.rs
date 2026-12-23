use super::{File, Read, Seek, WriteError, INVALID, MAX_BYTES};
use serde::de::IgnoredAny;
use std::io::BufReader;

/// Keep the JSON parser's nesting stack bounded even for malformed files.
/// Grammar and escape validation are left to serde_json.
#[derive(Default)]
struct Nesting {
    depth: usize,
    string: bool,
    escaped: bool,
}

impl Nesting {
    fn check(&mut self, text: &str) -> Result<(), WriteError> {
        for byte in text.bytes() {
            match byte {
                _ if self.escaped => self.escaped = false,
                b'\\' if self.string => self.escaped = true,
                b'"' => self.string = !self.string,
                b'[' | b'{' if !self.string => {
                    self.depth += 1;
                    if self.depth > 128 {
                        return Err(INVALID);
                    }
                }
                b']' | b'}' if !self.string => {
                    self.depth = self.depth.checked_sub(1).ok_or(INVALID)?;
                }
                _ => {}
            }
        }
        Ok(())
    }
}

pub(super) fn validate(file: &mut File, declared: &str) -> Result<&'static str, WriteError> {
    let json = match declared {
        "application/json" => true,
        "text/plain" => false,
        _ => return Err(INVALID),
    };
    let mut nesting = Nesting::default();
    let mut first = String::new();
    let mut buffer = [0; 16 * 1024];
    let mut carry = 0;
    let mut total = 0;
    loop {
        let n = file
            .read(&mut buffer[carry..])
            .map_err(|_| WriteError::FileIo)?;
        if n == 0 {
            if carry != 0 {
                return Err(INVALID);
            }
            break;
        }
        total += n as u64;
        if total > MAX_BYTES {
            return Err(WriteError::TooLarge);
        }
        let end = carry + n;
        let text = match std::str::from_utf8(&buffer[..end]) {
            Ok(text) => text,
            Err(error) if error.error_len().is_none() => {
                std::str::from_utf8(&buffer[..error.valid_up_to()]).map_err(|_| INVALID)?
            }
            Err(_) => return Err(INVALID),
        };
        if text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
        {
            return Err(INVALID);
        }
        if json {
            nesting.check(text)?;
        } else if first.len() < 32 {
            let part = if first.is_empty() {
                text.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            } else {
                text
            };
            first.extend(part.chars().take(32 - first.len()));
        }
        // An incomplete UTF-8 code point can straddle consecutive reads.
        let valid = text.len();
        carry = end - valid;
        buffer.copy_within(valid..end, 0);
    }
    if json {
        file.rewind().map_err(|_| WriteError::FileIo)?;
        serde_json::from_reader::<_, IgnoredAny>(BufReader::new(file.take(MAX_BYTES)))
            .map_err(|_| INVALID)?;
        return Ok("application/json");
    }
    first.make_ascii_lowercase();
    if [
        "#!",
        "<!",
        "<?",
        "<html",
        "<svg",
        "<script",
        "<head",
        "<body",
        "<iframe",
        "<object",
        "<embed",
        "<meta",
        "<link",
        "<style",
        "[internetshortcut]",
    ]
    .iter()
    .any(|tag| first.starts_with(tag))
    {
        return Err(INVALID);
    }
    Ok("text/plain")
}
