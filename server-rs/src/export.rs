//! Exported tables and data files. The page inside the Mac app cannot download anything, so the server writes the file into
//! Downloads and shows it in Finder (server.js).
use crate::app::open_detached;
use crate::error::{Result, friendly_storage_error, http_error};
use crate::file_store::atomic_write;
use crate::js::{JsStr, Maybe, Obj, Value, js_trim};
use crate::{node, obj, regex};
use std::sync::{Mutex, PoisonError};

fn directory() -> String {
    let set = std::env::var_os("TRADE_EXPORT_DIR").map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default();
    node::resolve(&if set.is_empty() { node::join(&node::home_dir(), "Downloads") } else { set }, "")
}

/// The last part of a name, without what a file name cannot hold. Marks that turn the writing direction go too: with them Finder
/// shows `a\u{202e}vsc.json` as `ajson.csv`.
pub fn safe_export_name(name: &JsStr) -> Result<String> {
    let name = name.to_utf8().replace('\\', "/");
    let forbidden = |c: char| {
        matches!(c, '\0'..='\u{1f}' | '\u{7f}' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    let base = node::basename(&name).replace(forbidden, "");
    let base = js_trim(base.trim_start_matches(|c| c == '.' || crate::js::is_js_space(c)));
    // macOS takes 255 bytes, and a Chinese character has three.
    if regex!(r"\.(csv|json|txt|xlsx)$", "i").find(base).is_none() || base.len() > 200 {
        return Err(http_error(400, "导出文件名不支持"));
    }
    Ok(base.into())
}

/// An Excel file is a zip archive and comes as base64; the others are text.
fn content(name: &str, body: &Obj) -> Result<Vec<u8>> {
    if !name.to_ascii_lowercase().ends_with(".xlsx") {
        let text = body.get("text").and_then(Value::as_str).ok_or_else(|| http_error(400, "导出内容必须是文字"))?;
        return Ok(text.to_utf8().into_owned().into_bytes());
    }
    let bytes = node::from_base64(&body.get("base64").and_then(Value::as_str).map(JsStr::to_utf8).unwrap_or_default());
    if bytes.starts_with(b"PK\x03\x04") { Ok(bytes) } else { Err(http_error(400, "导出内容不是 Excel 文件")) }
}

pub fn write(body: &Obj) -> Result<Obj> {
    let name = safe_export_name(&body.get("name").text_or_empty())?;
    let content = content(&name, body)?;
    let dir = directory();
    node::mkdir_all(&dir)?;
    let extension = node::extname(&name);
    let stem = &name[..name.len() - extension.len()];
    let candidates = (0..1000).map(|index| node::join(&dir, &if index == 0 { name.clone() } else { format!("{stem} ({index}){extension}") }));
    // Two exports at the same moment take turns, or both would find the same name free.
    static TURN: Mutex<()> = Mutex::new(());
    let turn = TURN.lock().unwrap_or_else(PoisonError::into_inner);
    let target = { candidates }.find(|file| !node::exists(file)).ok_or_else(|| http_error(409, "下载文件夹里同名文件太多"))?;
    atomic_write(&target, &content).map_err(|error| {
        // The usual reasons in Chinese, and never a path.
        let friendly = friendly_storage_error(error, "「下载」文件夹");
        if friendly.status.is_some() { friendly } else { http_error(500, "导出文件没有写成功") }
    })?;
    drop(turn);
    if cfg!(target_os = "macos") && std::env::var_os("TRADE_EXPORT_NO_REVEAL").is_none_or(|set| set != "1") {
        open_detached(&["-R", &target]);
    }
    Ok(obj! { "ok" => true, "path" => &target, "name" => node::basename(&target) })
}
