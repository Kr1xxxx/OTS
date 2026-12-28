//! Preferences of the page that must outlive its address: theme, accent, the notification list (ui-prefs.js).
//!
//! The page keeps them in localStorage, which belongs to the origin, and the port is part of the origin. This is the copy
//! that stays with the data folder: the page sends every change here, and the server puts the lot into the page it serves.
//! The server does not interpret the values. A value of null means "removed on purpose" and is kept.
use crate::error::{Result, http_error};
use crate::file_store::{atomic_write, read_json};
use crate::js::{JsStr, Obj, Value, json};
use crate::text;

const MAX_KEYS: usize = 32;
const MAX_VALUE_LENGTH: usize = 256 * 1024;
const PAGE_MARKER: &str = "<meta name=\"ots-prefs\" content=\"\">";

fn valid_key(key: &JsStr) -> bool {
    let bytes = key.bytes();
    let plain = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    (1..=64).contains(&bytes.len()) && plain(&bytes[0]) && bytes.iter().all(|b| plain(b) || *b == b'-')
}

fn valid_entry(key: &JsStr, value: &Value) -> bool {
    valid_key(key) && (*value == Value::Null || value.as_str().is_some_and(|text| text.len16() <= MAX_VALUE_LENGTH))
}

/// The served page with the preferences in its ots-prefs meta tag. A page without the tag is left alone.
pub fn page_with_prefs(html: &str, prefs: &Obj) -> String {
    let content = json::stringify_obj(prefs).replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;");
    html.replacen(PAGE_MARKER, &format!("<meta name=\"ots-prefs\" content=\"{content}\">"), 1)
}

pub fn read(file: &str) -> Obj {
    match read_json(file) {
        Ok(Value::Obj(raw)) => raw.iter().filter(|(key, value)| valid_entry(key, value)).take(MAX_KEYS).collect(),
        _ => Obj::new(),
    }
}

/// changes: a text stores a value, null records that it was removed.
pub fn write(file: &str, changes: Option<&Value>) -> Result<Obj> {
    let changes = changes.and_then(Value::as_obj).ok_or_else(|| http_error(400, "set 必须是对象"))?;
    let mut next = read(file);
    for (key, value) in changes.iter() {
        if !valid_key(&key) {
            return Err(http_error(400, text!["偏好名称不对：", key.head(40)]));
        }
        match value {
            Value::Null => {}
            Value::Str(text) if text.len16() <= MAX_VALUE_LENGTH => {}
            Value::Str(_) => return Err(http_error(400, text![key, " 太长了"])),
            _ => return Err(http_error(400, text![key, " 必须是文字"])),
        }
        next.set(key, value);
    }
    if next.len() > MAX_KEYS {
        return Err(http_error(400, "偏好太多了"));
    }
    atomic_write(file, json::stringify_obj(&next).as_bytes())?;
    Ok(next)
}
