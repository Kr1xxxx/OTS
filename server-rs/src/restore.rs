//! Putting a backup in place of the current data (server.js): first a backup of what is there, then the files change places,
//! then the pictures come back without touching any that exist. A journal on disk says how far it got, so that a start after a
//! crash either brings everything back or finishes tidying up.
use crate::attachments::{Refs, available_file_name, naming};
use crate::backup_names;
use crate::backups::open_backup;
use crate::error::{Error, Result, friendly_storage_error, http_error};
use crate::file_store::{atomic_write, read_json};
use crate::js::{JsStr, Maybe, Obj, Value, date, json, number};
use crate::laicai_sync::LaicaiSync;
use crate::storage::Storage;
use crate::{node, obj, regex};
use sha2::{Digest, Sha256};
use std::fs::{File, Metadata};
use std::io::Read;

/// The file at the end of a path of plain folders. A link or anything else on the way is refused; `None`: nothing there.
fn plain_file(root: &str, relative: &str) -> Result<Option<Metadata>> {
    let mut file = root.to_string();
    let mut parts = relative.split('/');
    loop {
        let about = match std::fs::symlink_metadata(&file) {
            Ok(about) => about,
            Err(error) if matches!(node::error_code(&error).as_str(), "ENOENT" | "ENOTDIR") => return Ok(None),
            Err(error) => return Err(node::system_error(&error, "lstat", &file)),
        };
        match parts.next() {
            None if about.is_file() => return Ok(Some(about)),
            Some(part) if about.is_dir() => file = node::join(&file, part),
            _ => return Err(Error::new("路径含有链接或文件类型不符")),
        }
    }
}

fn digest(file: &str) -> Result<Vec<u8>> {
    let mut hash = Sha256::new();
    let mut chunk = [0; 64 * 1024];
    let mut open = File::open(file).map_err(|error| node::system_error(&error, "open", file))?;
    loop {
        match open.read(&mut chunk).map_err(|error| node::system_error(&error, "read", file))? {
            0 => return Ok(hash.finalize().to_vec()),
            length => hash.update(&chunk[..length]),
        }
    }
}

/// Brings one picture back. `false`: it was here already.
fn bring_back(attachments: &str, backup: &str, relative: &str) -> Result<bool> {
    // An upload at this moment must not get the name in between.
    let _turn = naming();
    let existing = plain_file(attachments, relative)?;
    let kept = plain_file(backup, relative)?;
    let (target, source) = (node::join(attachments, relative), node::join(backup, relative));
    if let Some(existing) = existing {
        return match kept {
            Some(kept) if existing.len() != kept.len() || digest(&target)? != digest(&source)? => Err(Error::new("本机同名附件内容不同，已保留原文件")),
            _ => Ok(false),
        };
    }
    if kept.is_none() {
        return Err(Error::new("备份和本机均缺少此附件"));
    }
    let folder = node::dirname(&target);
    node::mkdir_private(folder)?;
    // Only a complete copy gets the name, so that a crash cannot leave half a picture under it.
    let unfinished = node::join(folder, &format!(".restore-{}.tmp", node::random_uuid()));
    let copied = node::copy(&source, &unfinished).and_then(|()| node::chmod(&unfinished, 0o600)).and_then(|()| node::rename(&unfinished, &target));
    node::remove(&unfinished)?;
    copied.map(|()| true)
}

fn merge_attachments(attachments: &str, backup: &str, refs: &Refs) -> Obj {
    let mut restored = 0;
    let mut failures: Vec<Value> = Vec::new();
    for target in refs {
        let relative = node::relative(attachments, target);
        match bring_back(attachments, backup, &relative) {
            Ok(copied) => restored += usize::from(copied),
            Err(error) => failures.push(obj! { "file" => relative, "reason" => if error.code.is_empty() { error.message } else { error.code.into() } }.into()),
        }
    }
    obj! { "restoredAttachments" => restored, "attachmentFailures" => failures }
}

impl Storage {
    /// What changes places in a restore.
    fn restored_files(&self) -> [String; 4] {
        let file = &self.paths.database_file;
        [file.clone(), format!("{file}-wal"), format!("{file}-shm"), self.paths.storage_marker.clone()]
    }

    fn staged(&self, id: &str) -> String {
        node::join(&self.paths.support_dir, &format!(".restore-{id}.sqlite"))
    }

    /// Before the restore was complete: every original goes back. After it (`committed`): the originals put aside are
    /// deleted. Doing it a second time is safe, also when the first time stopped halfway.
    fn finish_restore_journal(&self, file: &str, committed: bool) -> Result<()> {
        if !node::exists(file) {
            return Ok(());
        }
        let noted = read_json(file)?;
        let id = noted.get("id").text_or_empty().to_string();
        let draining = !committed && noted.get("phase") == Some(&"draining".into());
        let files = self.restored_files();
        let originals: Option<Vec<bool>> = noted.get("originals").and_then(Value::as_arr).and_then(|list| {
            let flags: Option<Vec<bool>> = list.iter().map(|flag| if let Value::Bool(flag) = flag { Some(*flag) } else { None }).collect();
            flags.filter(|flags| flags.len() == files.len())
        });
        if regex!("^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$").find(&id).is_none() || (!draining && originals.is_none()) {
            return Err(Error::new("备份恢复记录损坏"));
        }
        if !draining {
            let originals = originals.unwrap_or_default();
            let aside = |live: &str| format!("{live}.replaced-{id}");
            // Cut off while the backup was being opened, SQLite may have left a rollback journal of it. Beside the original
            // it would be played back into that one, so it goes before the original comes back.
            if !committed && (originals.first() == Some(&false) || node::exists(&aside(&files[0]))) {
                node::remove(&format!("{}-journal", files[0]))?;
            }
            for (live, was_there) in files.iter().zip(originals) {
                let aside = aside(live);
                if committed {
                    node::remove(&aside)?;
                } else if !was_there {
                    node::remove(live)?;
                } else if node::exists(&aside) {
                    node::rename(&aside, live)?;
                } else if !node::exists(live) {
                    return Err(Error::new(format!("恢复时找不到原文件 {}", node::basename(live))));
                }
            }
        }
        node::remove(&self.staged(&id))?;
        std::fs::remove_file(file).map_err(|error| node::system_error(&error, "unlink", file))
    }

    /// At the start: a restore that was cut off is taken back.
    pub(crate) fn undo_restore(&self) -> Result<()> {
        self.finish_restore_journal(&self.paths.pending_restore, false)
    }

    /// Deletes what a finished restore replaced. It can wait for the next start.
    pub(crate) fn clean_up_restore(&self) {
        if let Err(error) = self.finish_restore_journal(&self.paths.committed_restore, true) {
            crate::log!("Restore cleanup will be retried: {}", error.message);
        }
    }

    pub fn restore_backup(&mut self, name: &JsStr, sync: &LaicaiSync) -> Result<Obj> {
        self.ensure()?;
        let (source, _) = self.find_backup(name)?;
        if node::exists(&self.paths.pending_restore) {
            return Err(http_error(503, "上次恢复尚未结束，请重新启动服务以接回原库"));
        }
        self.finish_restore_journal(&self.paths.committed_restore, true)?;
        let id = node::random_uuid();
        let staged = self.staged(&id);
        let mut draining = false;
        let restored = self.restore_staged(name, &source, &id, &staged, &mut draining, sync);
        if draining {
            node::remove(&self.paths.pending_restore)?;
        }
        node::remove(&staged)?;
        restored
    }

    fn restore_staged(&mut self, name: &JsStr, source: &str, id: &str, staged: &str, draining: &mut bool, sync: &LaicaiSync) -> Result<Obj> {
        if node::exists(&format!("{source}-wal")) {
            // A raw copy of a database that would not open comes as a file and its WAL: SQLite writes both into one.
            open_backup(source)?.run("VACUUM INTO ?", &[staged.into()])?;
        } else {
            node::copy(source, staged)?;
        }
        open_backup(staged)?;
        let refs = self.backup_refs(staged)?;
        // The WhatsApp host stops writing before the writes under way are waited for and the current data is backed up.
        *draining = true;
        atomic_write(&self.paths.pending_restore, json::stringify(&obj! { "id" => id, "phase" => "draining" }.into()).as_bytes())?;
        if let Some(database) = &self.database
            && database.get("PRAGMA wal_checkpoint(TRUNCATE)", &[])?.is_some_and(|row| row.get("busy").truthy())
        {
            return Err(http_error(409, "数据库正被其他操作使用，请稍后再恢复"));
        }
        let safety = self.back_up_before_restore()?;

        let kept = sync.before_restore(self);
        let revision = number::string_to_number(&self.metadata_or("revision", "0")?);
        let previous = if self.database.is_some() { js_max(self.revision, revision) } else { self.revision };
        self.database = None;
        self.integrity = None;
        self.mode = "restoring";
        let attachments = match self.swap_in(name, source, id, staged, draining, previous, &refs) {
            Ok(attachments) => attachments,
            Err(error) => {
                self.database = None;
                self.mode = "error";
                if let Err(failed) = self.undo_restore().and_then(|()| self.initialize()) {
                    self.error = format!("恢复失败，原数据库回滚未完成：{}", failed.message);
                    return Err(http_error(500, &self.error));
                }
                return Err(http_error(500, format!("恢复没有完成，数据保持原样：{}", error.message)));
            }
        };
        sync.after_restore(self, kept.as_ref());
        self.clean_up_restore();
        let mut answer = obj! { "ok" => true, "databaseRestored" => true, "restored" => name, "revision" => self.revision, "safetyBackup" => safety };
        attachments.iter().for_each(|(name, value)| answer.set(name, value));
        answer.set("counts", self.counts()?);
        answer.set("backups", self.backup_summary()?);
        Ok(answer)
    }

    /// Without this backup nothing is restored. Returns its name, `""` when there is nothing to keep.
    fn back_up_before_restore(&mut self) -> Result<Value> {
        if self.mode == "sqlite" && self.database.is_some() {
            // The old ones stay this time: the one to restore may be one that is due to go, and it is still needed.
            let made = self.create_backup("restore", false)?;
            if !made.get("ok").truthy() {
                return Err(http_error(503, format!("恢复前的备份没有生成，没有恢复：{}", made.get("message").text_or_empty())));
            }
            return Ok(made.get("name").cloned().unwrap_or(Value::Null));
        }
        let file = self.paths.database_file.clone();
        if !node::exists(&file) {
            return Ok("".into());
        }
        // The database would not open (another one's marker, say): its files are kept as they are.
        let name = available_file_name(&self.backup_dir, &format!("trade-order-data-{}-before-restore", backup_names::timestamp()), "sqlite");
        let target = node::join(&self.backup_dir, &name);
        let copy = || -> Result<()> {
            node::copy(&file, &target)?;
            let wal = format!("{file}-wal");
            if node::exists(&wal) { node::copy(&wal, &format!("{target}-wal")) } else { Ok(()) }
        };
        if let Err(error) = copy() {
            node::remove(&target)?;
            return Err(friendly_storage_error(error, "备份目录"));
        }
        Ok(name.into())
    }

    /// The originals move aside, the backup takes their place and is brought up to date.
    #[allow(clippy::too_many_arguments)]
    fn swap_in(&mut self, name: &JsStr, source: &str, id: &str, staged: &str, draining: &mut bool, previous: f64, refs: &Refs) -> Result<Obj> {
        let files = self.restored_files();
        let originals: Vec<bool> = files.iter().map(|file| node::exists(file)).collect();
        let flags: Vec<Value> = originals.iter().map(|flag| Value::Bool(*flag)).collect();
        atomic_write(&self.paths.pending_restore, json::stringify(&obj! { "id" => id, "originals" => flags }.into()).as_bytes())?;
        *draining = false;
        for (file, _) in files.iter().zip(&originals).filter(|(_, there)| **there) {
            node::rename(file, &format!("{file}.replaced-{id}"))?;
        }
        node::rename(staged, &self.paths.database_file)?;
        self.open_file()?;
        self.require_integrity()?;
        // Higher than both: a save from a page that is still open gets 409 instead of writing the old data back.
        let revision = js_max(previous, number::string_to_number(&self.metadata_or("revision", "0")?)) + 1.0;
        self.set_metadata("revision", &number::number_to_string(revision))?;
        if self.metadata("initialized")?.is_empty() {
            self.set_metadata("initialized", "1")?;
        }
        self.set_metadata("restored_from", &name.to_utf8())?;
        self.set_metadata("restored_at", &date::now_iso())?;
        // The person chose this backup: its database is the one of this folder from now on.
        self.write_storage_marker()?;
        self.revision = revision;
        self.mode = "sqlite";
        self.error.clear();
        node::remove(&self.paths.migration_error)?;
        let _ = node::chmod(&self.paths.database_file, 0o600);
        self.give_customers_ids(false);
        let attachments = merge_attachments(&self.attachments().root, &format!("{source}.attachments"), refs);
        node::rename(&self.paths.pending_restore, &self.paths.committed_restore)?;
        Ok(attachments)
    }
}

/// `Math.max`: NaN when one is.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else { a.max(b) }
}
