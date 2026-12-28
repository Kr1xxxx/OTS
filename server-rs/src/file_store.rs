//! Small files of the server: settings, caches, markers (file-store.js).
use crate::error::{Error, Result};
use crate::js::{JsStr, Value, json};
use crate::node;
use std::fs::OpenOptions;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;

pub fn read_json(file: &str) -> Result<Value> {
    Ok(json::parse(&JsStr::from_utf8_lossy(&node::read(file)?))?)
}

/// Written to a temporary file beside the target and renamed over it: a crash or a full disk leaves the old file in place,
/// never half of the new one. The file is readable by the user only.
pub fn atomic_write(file: &str, content: &[u8]) -> Result<()> {
    let name = format!(".{}.{}.{}.tmp", node::basename(file), std::process::id(), node::hex(&node::random_bytes::<6>()));
    let tmp = node::join(node::dirname(file), &name);
    let write = || -> Result<()> {
        let mut open = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp).map_err(|error| node::system_error(&error, "open", &tmp))?;
        open.write_all(content).map_err(|error| node::system_error(&error, "write", ""))?;
        open.sync_all().map_err(|error| node::system_error(&error, "fsync", ""))?;
        drop(open);
        node::rename(&tmp, file)?;
        node::chmod(file, 0o600)
    };
    write().inspect_err(|_| {
        let _ = node::remove(&tmp);
    })
}

/// Only the app can initialize a marker on first open. Other database clients require an existing match.
pub fn verify_storage_marker(file: &str, database_id: &str, require_match: bool) -> Result<()> {
    if !require_match && !node::exists(file) {
        return Ok(());
    }
    use crate::js::Maybe;
    let expected = read_json(file)?.get("databaseId").text_or_empty();
    if !expected.is_empty() && expected == *database_id {
        return Ok(());
    }
    if require_match || (!expected.is_empty() && !database_id.is_empty()) {
        return Err(Error::new("SQLite database identity does not match the storage marker"));
    }
    Ok(())
}
