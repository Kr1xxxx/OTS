//! The routes around the data itself: reading and saving it, pictures, backups, exports and the folders (server.js).
use crate::attachment_cleanup::CleanupAfterSave;
use crate::backup_names;
use crate::error::{Error, Result, http_error};
use crate::guard::{read_body, read_json_body};
use crate::http::Body;
use crate::js::{Maybe, Obj, Value};
use crate::laicai_sync::LaicaiSync;
use crate::state::{self, Save};
use crate::storage::SharedStorage;
use crate::tinify::Tinify;
use crate::{app, export, lark_cli, node, obj, regex};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use url::Url;

const BUNDLE_ID: &str = "com.local.tradeordersystem";

pub struct Data {
    storage: SharedStorage,
    sync: Arc<LaicaiSync>,
    tinify: Tinify,
    cleanup: Arc<CleanupAfterSave>,
    resources_dir: String,
}

/// 503 for a backup that was not made: the page stops what it was about to do.
fn made(result: Obj) -> (u16, Obj) {
    (if result.get("ok").truthy() { 200 } else { 503 }, result)
}

impl Data {
    pub fn from_env(storage: &SharedStorage, sync: &Arc<LaicaiSync>, resources_dir: String) -> Data {
        let secrets_dir = storage.lock().paths.secrets_dir.clone();
        Data {
            storage: storage.clone(),
            sync: sync.clone(),
            tinify: Tinify::from_env(&secrets_dir),
            cleanup: Arc::new(CleanupAfterSave::from_env(storage.clone())),
            resources_dir,
        }
    }

    pub fn route(&self, method: &str, path: &str, body: &mut Body) -> Result<Option<(u16, Obj)>> {
        let answer = match (method, path) {
            ("GET", "/api/data") => {
                let mut storage = self.storage.lock();
                storage.ensure()?;
                storage.current_state_with_revision()?
            }
            ("POST", "/api/save") => self.save(read_json_body(body, path, false)?)?,
            ("POST", "/api/attachments") => {
                let body = read_json_body(body, path, false)?;
                let attachments = {
                    let mut storage = self.storage.lock();
                    storage.ensure()?;
                    storage.attachments()
                };
                attachments.save(&body, &self.tinify)?
            }
            ("POST", "/api/check-attachments") => {
                let body = read_json_body(body, path, false)?;
                let attachments = self.storage.lock().attachments();
                attachments.check(body.get("urls"))?
            }
            ("POST", "/api/delete-attachments") => {
                let body = read_json_body(body, path, false)?;
                obj! { "ok" => true, "deleted" => self.storage.lock().delete_attachments(body.get("urls").items())? }
            }
            ("POST", "/api/backup-before-change") => {
                let body = read_json_body(body, path, true)?;
                let reason = body.get("reason").and_then(Value::as_str).and_then(|reason| reason.as_str());
                let reason = reason.filter(|reason| backup_names::REASONS.contains(reason)).unwrap_or("change");
                return self.storage.lock().create_backup(reason, true).map(made).map(Some);
            }
            ("POST", "/api/manual-backup") => {
                read_body(body, path)?;
                return self.storage.lock().create_backup("", true).map(made).map(Some);
            }
            ("GET", "/api/backups") => self.storage.lock().list_backups()?,
            ("POST", "/api/backup-preview") => {
                let body = read_json_body(body, path, false)?;
                self.storage.lock().preview_backup(&body.get("name").text_or_empty())?
            }
            ("POST", "/api/restore-backup") => {
                let body = read_json_body(body, path, false)?;
                self.storage.lock().restore_backup(&body.get("name").text_or_empty(), &self.sync)?
            }
            ("GET", "/api/backup-settings") => self.storage.lock().backup_summary()?,
            ("POST", "/api/backup-settings") => {
                let body = read_json_body(body, path, true)?;
                self.storage.lock().set_backup_dir(&body.get("backupDir").text_or_empty())?
            }
            ("POST", "/api/choose-backup-folder") => {
                read_body(body, path)?;
                match choose_folder()? {
                    Some(dir) => self.storage.lock().set_backup_dir(&dir.as_str().into())?,
                    None => obj! { "ok" => false, "cancelled" => true },
                }
            }
            ("GET", "/api/storage-usage") => {
                let usage = self.storage.lock().usage(&self.resources_dir, BUNDLE_ID)?;
                usage.measure()
            }
            ("POST", "/api/export-file") => export::write(&read_json_body(body, path, false)?)?,
            ("POST", "/api/open-data-folder") => {
                read_body(body, path)?;
                let mut storage = self.storage.lock();
                storage.ensure()?;
                let dir = &storage.paths.support_dir;
                app::open_detached(&[dir]);
                obj! { "ok" => true, "path" => dir }
            }
            ("POST", "/api/open-attachment-folder") => {
                let body = read_json_body(body, path, false)?;
                let mut storage = self.storage.lock();
                storage.ensure()?;
                let attachments = storage.attachments();
                let target = attachments.target(&body.get("fileUrl").text_or_empty())?;
                let folder = node::dirname(&target);
                if !folder.starts_with(&format!("{}/", attachments.root)) {
                    return Err(http_error(400, "unsupported folder"));
                }
                app::open_detached(&[folder]);
                obj! { "ok" => true, "path" => folder }
            }
            ("POST", "/api/open-url") => open_url(&read_json_body(body, path, false)?)?,
            _ => return Ok(None),
        };
        Ok(Some((200, answer)))
    }

    fn save(&self, mut body: Obj) -> Result<Obj> {
        // There, unlike in the request around it, `null` counts: as revision 0.
        let own_revision = |state: &Value| state.get("baseRevision").cloned();
        let asked = body.get("baseRevision").filter(|revision| **revision != Value::Null).cloned();
        let (body, state) = if matches!(body.get("state"), Some(Value::Obj(_) | Value::Arr(_))) {
            let state = body.remove("state").unwrap_or(Value::Null);
            (body, state)
        } else {
            (body.clone(), Value::Obj(body))
        };
        let base_revision = asked.or_else(|| own_revision(&state));
        // The page sends this when it swaps the whole data: an import, the demo data, undoing either.
        let replaced = body.get("customerInference") == Some(&Value::Bool(false));
        let mut answer = obj! { "ok" => true };
        {
            let mut storage = self.storage.lock();
            storage.ensure()?;
            storage.open_database()?;
            let save = Save {
                migration: false,
                base_revision: base_revision.as_ref(),
                save_id: body.get("saveId"),
                customer_moves: body.get("customerMoves").items(),
                customer_deletes: body.get("customerDeletes").items(),
                no_guessing: replaced,
            };
            let written = storage.write_state(state::normalize(state)?, &save)?;
            answer.set("storageMode", storage.mode);
            written.iter().for_each(|(name, value)| answer.set(name, value));
            answer.set("backup", storage.automatic_backup());
            // Under the same lock: orders that were imported must not be sent before the sync has stopped for them.
            self.sync.after_save(&mut storage, replaced);
        }
        self.cleanup.schedule();
        Ok(answer)
    }
}

/// The panel macOS shows for a folder. Nothing: the person closed it.
fn choose_folder() -> Result<Option<String>> {
    if !cfg!(target_os = "macos") {
        return Err(http_error(400, "请在 Mac App 内选择备份目录"));
    }
    let script = "POSIX path of (choose folder with prompt \"选择备份目录（建议选 iCloud Drive 或网盘里的文件夹）\")";
    let program = "/usr/bin/osascript";
    let child = node::command(program).args(["-e", script]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
    let child = child.map_err(|error| http_error(500, node::system_error(&error, "spawn", program).message))?;
    let ended = lark_cli::collect(child, Instant::now() + Duration::from_secs(180));
    let (out, err, code) = ended.ok_or_else(|| http_error(408, "选择目录超时"))?;
    if code == Some(0) {
        return Ok(Some(out.trim().to_string()));
    }
    if regex!("-128|User canceled", "i").find(&err.to_utf8()).is_some() {
        return Ok(None);
    }
    let said = err.trim();
    Err(http_error(500, if said.is_empty() { "选择目录失败".into() } else { said }))
}

/// Opens the page of a carrier in the browser, and no other.
fn open_url(body: &Obj) -> Result<Obj> {
    let unsupported = || http_error(400, "unsupported url");
    let url = Url::parse(&body.get("url").text_or_empty().to_utf8()).map_err(|_| unsupported())?;
    let host = url.host_str().unwrap_or_default().to_lowercase();
    let known = ["dhl.com", "fedex.com", "ups.com"].iter().any(|domain| host == *domain || host.ends_with(&format!(".{domain}")));
    if url.scheme() != "https" || !known {
        return Err(unsupported());
    }
    // What was checked is opened, not what was sent.
    let program = "/usr/bin/open";
    let opened = node::command(program).arg(url.as_str()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    let status = opened.map_err(|error| Error::new(format!("spawn {program} {}", node::error_code(&error))))?;
    if !status.success() {
        return Err(Error::new(format!("open exited {}", status.code().map_or("null".into(), |code| code.to_string()))));
    }
    Ok(obj! { "ok" => true })
}
