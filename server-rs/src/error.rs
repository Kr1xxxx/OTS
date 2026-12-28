//! What goes wrong in a route, with what the answer to the page needs (http-error.js).
use crate::js::json::JsonError;
use crate::js::{JsStr, Obj};

/// Without a status it is an unexpected error: the page gets 500, and a sentence of its own for the common causes.
#[derive(Debug, Clone, Default)]
pub struct Error {
    pub status: Option<u16>,
    pub message: JsStr,
    /// `ENOENT` and the like
    pub code: String,
    /// More fields for the answer.
    pub details: Option<Box<Obj>>,
    pub current_revision: Option<f64>,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(message: impl Into<JsStr>) -> Self {
        Error { message: message.into(), ..Error::default() }
    }

    pub fn details(mut self, details: Obj) -> Self {
        self.details = Some(Box::new(details));
        self
    }
}

/// An error the caller caused: the status and the text for the page.
pub fn http_error(status: u16, message: impl Into<JsStr>) -> Error {
    Error { status: Some(status), ..Error::new(message) }
}

impl From<JsonError> for Error {
    fn from(error: JsonError) -> Self {
        Error::new(error.0)
    }
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        let message = match &error {
            rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
            rusqlite::Error::SqlInputError { msg, .. } => msg.clone(),
            other => other.to_string(),
        };
        Error { code: "ERR_SQLITE_ERROR".into(), ..Error::new(message) }
    }
}

/// Common storage errors in plain words. The code tells the page which one it was.
pub fn friendly_save_error(error: &Error) -> Option<(&'static str, &'static str)> {
    let text = format!("{} {}", error.code, error.message).to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| text.contains(word));
    if has(&["sqlite_full", "disk is full", "enospc"]) {
        return Some(("disk-full", "Mac 磁盘空间不足，数据没有存进去。清理出空间后会自动继续保存。"));
    }
    if has(&["sqlite_busy", "sqlite_locked", "database is locked"]) {
        return Some(("db-busy", "数据库正被其他程序占用，稍后会自动重试。"));
    }
    if has(&["eacces", "eperm", "sqlite_readonly", "readonly database"]) {
        return Some(("no-permission", "没有权限写入数据目录，请检查文件夹权限。"));
    }
    None
}

/// The usual reasons why a file could not be written, in plain words; any other error stays as it is. where_: the folder as
/// the page calls it.
pub fn friendly_storage_error(error: Error, where_: &str) -> Error {
    let text = format!("{} {}", error.code, error.message).to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| text.contains(word));
    let friendly = |status, code: &str, message: &str| Error { code: code.into(), ..http_error(status, format!("{where_}{message}")) };
    if has(&["enospc", "sqlite_full", "disk is full", "no space"]) {
        return friendly(507, "disk_full", "所在的磁盘空间不足，请清理磁盘或换一个目录");
    }
    if has(&["eacces", "eperm", "erofs", "read-only file system", "readonly"]) {
        return friendly(500, "no_permission", "没有写入权限，请换一个目录");
    }
    if has(&["enoent", "enotdir", "eio", "etimedout"]) {
        return friendly(503, "unavailable", "暂时不可用（网盘或外置盘没有连上？）");
    }
    error
}
