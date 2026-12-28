//! What Chrome starts when the WhatsApp extension has something to say (whatsapp-native-host.js): one request on stdin, one
//! answer on stdout, each with its length in four bytes before it. Nothing else may go to stdout.
use crate::db::Db;
use crate::error::{Error, Result};
use crate::file_store::verify_storage_marker;
use crate::js::{JsStr, Maybe, Obj, Value, json};
use crate::storage::{Paths, support_dir};
use crate::whatsapp::WhatsApp;
use crate::{node, obj};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::MetadataExt;

const MAX_REQUEST: u32 = 4 * 1024 * 1024;

/// Reads the request and gives the answer. An early end is no error of the caller's to explain: there is nothing to answer to.
fn answer(input: &mut impl Read) -> Result<Obj> {
    let incomplete = |_| Error::new("同步请求不完整");
    let mut length = [0; 4];
    input.read_exact(&mut length).map_err(incomplete)?;
    let length = u32::from_le_bytes(length);
    if length > MAX_REQUEST {
        return Err(Error::new("同步批次过大"));
    }
    let mut request = vec![0; length as usize];
    input.read_exact(&mut request).map_err(incomplete)?;
    let request = json::parse(&JsStr::from_utf8_lossy(&request))?;
    if request == Value::Null {
        return Err(Error::new("Cannot read properties of null (reading 'action')"));
    }
    let action = request.get("action").and_then(Value::as_str).and_then(JsStr::as_str).unwrap_or_default();
    if !["status", "search", "bind", "sync"].contains(&action) {
        return Err(Error::new("不支持的同步操作"));
    }
    let nothing = Value::Obj(Obj::new());
    let payload = request.get("payload").or_none().unwrap_or(&nothing);
    with_database(|store| match action {
        "status" => store.status(),
        "search" => store.search(payload),
        "bind" => store.bind(payload),
        _ => store.sync(payload),
    })
}

fn with_database(work: impl FnOnce(&WhatsApp) -> Result<Obj>) -> Result<Obj> {
    let paths = Paths::new(&support_dir(), "");
    let check_not_restoring = || {
        if node::exists(&paths.pending_restore) { Err(Error::new("订单系统正在恢复备份，请在恢复完成后重试")) } else { Ok(()) }
    };
    let file = &paths.database_file;
    let identity = || match std::fs::metadata(file) {
        Ok(meta) => Ok(Some((meta.dev(), meta.ino()))),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(error) => Err(node::system_error(&error, "stat", file)),
    };
    check_not_restoring()?;
    let Some(expected) = identity()? else { return Err(Error::new("请先打开一次外贸订单跟进系统")) };
    // Closed without COMMIT, it takes back what was written.
    let db = Db::open(file)?;
    // A restore first blocks new requests of this program, then waits for the writers. Look again once the database is locked:
    // a request that began on the previous file must never confirm a write to what is no longer the database.
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE")?;
    check_not_restoring()?;
    if identity()? != Some(expected) {
        return Err(Error::new("订单数据库已切换，请重试"));
    }
    if !node::exists(&paths.storage_marker) {
        return Err(Error::new("请先打开订单系统，确认数据库已初始化"));
    }
    let metadata = |key: &str| -> Result<String> {
        let row = db.get("SELECT value FROM metadata WHERE key = ?", &[key.into()])?;
        Ok(row.as_ref().and_then(|row| row.get("value")).text_or_empty().to_string())
    };
    if metadata("initialized")?.is_empty() {
        return Err(Error::new("订单数据库尚未初始化"));
    }
    verify_storage_marker(&paths.storage_marker, &metadata("database_id")?, true)?;
    WhatsApp::prepare(&db)?;
    let result = work(&WhatsApp::in_transaction(&db))?;
    db.exec("COMMIT")?;
    db.close()?;
    Ok(result)
}

pub fn run() {
    let answer = answer(&mut std::io::stdin().lock()).unwrap_or_else(|error| {
        let mut failed = obj! { "ok" => false };
        if error.code == "STALE_BINDING" {
            failed.set("code", &error.code);
        }
        failed.set("message", if error.message.is_empty() { "同步失败".into() } else { error.message.head(300) });
        failed
    });
    let text = json::stringify_obj(&answer);
    let mut out = std::io::stdout().lock();
    // Chrome may be gone already; then there is nobody to tell.
    let _ = out.write_all(&(text.len() as u32).to_le_bytes()).and_then(|()| out.write_all(text.as_bytes())).and_then(|()| out.flush());
}
