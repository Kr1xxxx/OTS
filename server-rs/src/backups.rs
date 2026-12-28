//! Backups: a copy of the database and a folder of the pictures it refers to, made by hand, before something drastic and by
//! itself about once an hour (server.js).
use crate::attachments::{Refs, available_file_name};
use crate::backup_attachments::Copier;
use crate::backup_names::{self, BackupName};
use crate::db::Db;
use crate::error::{Error, Result, friendly_storage_error, http_error};
use crate::file_store::{atomic_write, read_json};
use crate::js::{JsStr, Maybe, Obj, Value, date, json};
use crate::state_diff::{diff_states, payload_counts};
use crate::storage::Storage;
use crate::{node, obj};

const HOUR_MS: f64 = 60.0 * 60.0 * 1000.0;

/// The pictures a backup could not take because they are not on this Mac.
struct Missing {
    count: usize,
    /// The number of each order and how many of its files.
    orders: Vec<(JsStr, usize)>,
}

impl Missing {
    fn listed(&self) -> Vec<Value> {
        self.orders.iter().map(|(num, files)| obj! { "orderNum" => num, "files" => *files }.into()).collect()
    }

    fn message(&self) -> String {
        let names: Vec<String> = self.orders.iter().take(10).map(|(num, _)| num.to_string()).collect();
        let more = if self.orders.len() > 10 { format!(" 等 {} 个订单", self.orders.len()) } else { String::new() };
        format!("已备份，但 {} 个附件文件在本机找不到（订单 {}{more}），这些图片没有进备份。", self.count, names.join("、"))
    }
}

/// How many rows a table has, 0 when it is not there.
fn table_count(db: &Db, table: &str) -> f64 {
    db.count(&format!("SELECT COUNT(*) AS count FROM {table}")).unwrap_or(0.0)
}

/// What a backup holds, for the choice of one to restore.
fn counts_in(db: &Db, data: &Obj) -> Obj {
    let mut counts = payload_counts(data);
    counts.set("subscriptions", table_count(db, "subscriptions"));
    // The tables of the first version of the costs count too: a database from then has not been moved yet.
    counts.set("costs", ["cost_items", "cost_months", "alibaba_costs", "alibaba_ad_months"].iter().map(|table| table_count(db, table)).sum::<f64>());
    counts.set("myTasks", table_count(db, "my_tasks"));
    counts.set("whatsappMessages", table_count(db, "whatsapp_messages"));
    counts
}

fn missing_count(backup: &str) -> f64 {
    let noted = read_json(&format!("{backup}.missing.json")).unwrap_or(Value::Null);
    Some(noted.get("count").number()).filter(|count| !count.is_nan()).unwrap_or(0.0)
}

/// Opens a backup that is whole and has the tables of this app.
pub fn open_backup(file: &str) -> Result<Db> {
    let unreadable = |error: Error| http_error(422, format!("这份备份打不开：{}", error.message.head(120)));
    let db = Db::open_read_only(file).map_err(unreadable)?;
    let row = db.get("PRAGMA integrity_check", &[]).map_err(unreadable)?;
    let integrity = row.as_ref().and_then(|row| row.get("integrity_check")).or_none().map_or("unknown".into(), Value::to_js_string);
    if integrity != *"ok" {
        return Err(http_error(422, format!("这份备份已损坏：{}", integrity.head(120))));
    }
    for table in ["metadata", "orders", "customers"] {
        if !db.has_table(table).map_err(unreadable)? {
            return Err(http_error(422, "这不是本系统的数据库备份"));
        }
    }
    Ok(db)
}

impl Storage {
    // ---- the folder ----

    /// Another folder for the backups (iCloud Drive, say), or the usual one again.
    pub fn set_backup_dir(&mut self, input: &JsStr) -> Result<Obj> {
        let dir = input.trim().to_string();
        if dir.is_empty() || dir == "default" {
            let _ = node::remove(&self.paths.backup_settings);
            self.backup_dir = self.paths.default_backup_dir.clone();
            self.backup_dir_error.clear();
            self.prepare_backup_dir()?;
            return self.backup_summary();
        }
        if !dir.starts_with('/') {
            return Err(http_error(400, "备份目录要用完整路径"));
        }
        let dir = node::resolve("/", &dir);
        if node::is_inside(&dir, &self.paths.attachments_dir) || node::is_inside(&self.paths.support_dir, &dir) {
            return Err(http_error(400, "备份目录不能是数据目录本身或附件目录"));
        }
        let usable = node::mkdir_all(&dir).and_then(|()| node::check_writable(&dir));
        usable.map_err(|error| http_error(400, format!("备份目录不可写：{}", error.message)))?;
        atomic_write(&self.paths.backup_settings, json::stringify_pretty(&obj! { "backupDir" => &dir }.into()).as_bytes())?;
        self.backup_dir = dir;
        self.backup_dir_error.clear();
        self.backup_summary()
    }

    pub fn backup_summary(&mut self) -> Result<Obj> {
        self.ensure()?;
        let mut backups: Vec<_> = node::read_dir(&self.backup_dir)?.iter().filter_map(|name| backup_names::parse(name)).collect();
        backups.reverse();
        let meta = read_json(&self.paths.backup_meta).unwrap_or(Value::Null);
        let ending = |end: &str| backups.iter().filter(|backup| backup.name.ends_with(end)).count();
        let at = Some(meta.get("lastBackupAt").number()).filter(|at| !at.is_nan()).unwrap_or(0.0);
        let oldest = backups.iter().filter(|backup| backup.name.ends_with(".sqlite")).map(|backup| backup.at).min();
        Ok(obj! {
            "ok" => true,
            "count" => backups.len(),
            "sqliteCount" => ending(".sqlite"),
            "jsonCount" => ending(".json"),
            "latest" => backups.first().map(|backup| &backup.name),
            "dir" => &self.backup_dir,
            "defaultDir" => &self.paths.default_backup_dir,
            "isDefault" => self.backup_dir == self.paths.default_backup_dir,
            "dirError" => &self.backup_dir_error,
            "lastBackupAt" => at,
            "lastBackupFile" => meta.get("lastBackupFile").or_none().cloned().unwrap_or_else(|| "".into()),
            "oldestBackupAt" => oldest.unwrap_or(0),
        })
    }

    /// The first six characters of the database's id. Two Macs may keep their backups in one iCloud folder: each deletes only
    /// its own.
    fn database_tag(&self) -> String {
        let id = self.metadata("database_id").unwrap_or_default().to_lowercase();
        id.chars().filter(|c| c.is_ascii_digit() || ('a'..='f').contains(c)).take(6).collect()
    }

    // ---- making one ----

    fn missing_attachments(&self) -> Result<Missing> {
        let mut missing = Missing { count: 0, orders: Vec::new() };
        for row in self.database()?.all("SELECT num, data_json FROM orders", &[])? {
            let mut refs = Refs::new();
            self.attachments().collect(&json::parse(&row.get("data_json").text_or_empty())?, &mut refs);
            let files = refs.iter().filter(|file| !node::exists(file)).count();
            if files == 0 {
                continue;
            }
            missing.count += files;
            let num = row.get("num").text_or_empty().trim();
            let num = if num.is_empty() { "未编号订单".into() } else { num };
            match missing.orders.iter_mut().find(|(known, _)| *known == num) {
                Some((_, count)) => *count += files,
                None => missing.orders.push((num, files)),
            }
        }
        Ok(missing)
    }

    /// The attachments of the newest earlier backup of this database: what the next one can share files with.
    fn previous_attachments(&self, tag: &str) -> Result<String> {
        let own = backup_names::own(&node::read_dir(&self.backup_dir)?, tag);
        let dirs = own.iter().map(|backup| format!("{}.attachments", node::join(&self.backup_dir, &backup.name)));
        Ok(dirs.into_iter().find(|dir| node::exists(dir)).unwrap_or_default())
    }

    /// A backup interrupted halfway (the app was force-quit, the disk went away) leaves its unfinished files behind.
    fn remove_unfinished(&self, now: i64) -> Result<()> {
        for name in node::read_dir(&self.backup_dir)? {
            let unfinished = name.strip_suffix(".partial").or_else(|| name.strip_suffix(".partial.attachments"));
            let file = node::join(&self.backup_dir, &name);
            if unfinished.is_some_and(backup_names::is_backup) && node::mtime_ms(&file).is_some_and(|at| now - at > 60 * 60 * 1000) {
                let _ = node::remove_all(&file);
            }
        }
        Ok(())
    }

    fn copy_attachments(&self, backup: &str, previous: String) -> Result<Copier> {
        let dir = format!("{backup}.attachments");
        node::mkdir_private(&dir)?;
        let mut copier = Copier::new(previous);
        for source in self.backup_refs(backup)? {
            // What is not on this Mac (a file from another one was imported, old pictures were deleted) is in the list of
            // missing ones and does not stop the backup.
            if !node::exists(&source) {
                continue;
            }
            let relative = node::relative(&self.paths.attachments_dir, &source);
            let target = node::join(&dir, &relative);
            node::mkdir_private(node::dirname(&target))?;
            copier.place(&source, &target, &relative)?;
        }
        Ok(copier)
    }

    /// The backup that comes by itself, unless the last one is less than an hour old. It never stops what it belongs to.
    pub fn automatic_backup(&mut self) -> Obj {
        let recent = || -> Result<bool> {
            self.ensure()?;
            let last = read_json(&self.paths.backup_meta).unwrap_or(Value::Null);
            let at = last.get("lastBackupAt").or_none().number();
            Ok(self.mode == "sqlite" && date::now_ms() as f64 - at < HOUR_MS)
        };
        let made = match { recent }() {
            Ok(true) => Ok(obj! { "ok" => true, "skipped" => true }),
            Ok(false) => self.create_backup("", true),
            Err(error) => Err(error),
        };
        made.unwrap_or_else(|error| {
            let message = if error.message.is_empty() { "automatic backup failed".into() } else { error.message };
            obj! { "ok" => false, "message" => message }
        })
    }

    /// Makes a backup now. reason: what is about to happen (backup_names::REASONS), `""` for nothing in particular. rotate:
    /// afterwards the old ones that are no longer needed go.
    pub fn create_backup(&mut self, reason: &str, rotate: bool) -> Result<Obj> {
        self.ensure()?;
        if self.mode != "sqlite" || self.database.is_none() {
            return Ok(obj! { "ok" => false, "message" => if self.error.is_empty() { "SQLite unavailable" } else { &self.error } });
        }
        let now = date::now_ms();
        let tag = self.database_tag();
        let mut base = format!("trade-order-data-{}", backup_names::timestamp());
        if !tag.is_empty() {
            base += &format!("-{tag}");
        }
        if !reason.is_empty() {
            base += &format!("-before-{reason}");
        }
        let name = available_file_name(&self.backup_dir, &base, "sqlite");
        let file = node::join(&self.backup_dir, &name);
        let unfinished = format!("{file}.partial");
        let missing = self.missing_attachments()?;
        let _ = self.remove_unfinished(now);
        self.database()?.exec("PRAGMA wal_checkpoint(FULL)")?;
        let make = || -> Result<Copier> {
            let previous = self.previous_attachments(&tag)?;
            self.database()?.exec(&format!("VACUUM INTO '{}'", unfinished.replace('\'', "''")))?;
            node::chmod(&unfinished, 0o600)?;
            let copier = self.copy_attachments(&unfinished, previous)?;
            if missing.count > 0 {
                let noted = obj! { "missingAttachments" => missing.listed(), "count" => missing.count };
                atomic_write(&format!("{file}.missing.json"), json::stringify_pretty(&noted.into()).as_bytes())?;
            }
            node::rename(&format!("{unfinished}.attachments"), &format!("{file}.attachments"))?;
            node::rename(&unfinished, &file)?;
            Ok(copier)
        };
        let copier = match make() {
            Ok(copier) => copier,
            Err(error) => {
                node::remove(&unfinished)?;
                node::remove_all(&format!("{unfinished}.attachments"))?;
                node::remove_all(&format!("{file}.attachments"))?;
                node::remove(&format!("{file}.missing.json"))?;
                return Err(friendly_storage_error(error, "备份目录"));
            }
        };
        let mut rotated = 0;
        if rotate {
            let names = node::read_dir(&self.backup_dir).unwrap_or_default();
            for old in backup_names::to_rotate(&names, now, &tag).iter().filter(|old| **old != name) {
                if self.remove_backup(old).is_err() {
                    break;
                }
                rotated += 1;
            }
        }
        let meta = obj! { "lastBackupAt" => now, "lastBackupFile" => &file };
        atomic_write(&self.paths.backup_meta, json::stringify_pretty(&meta.into()).as_bytes())?;
        let summary = self.backup_summary()?;
        let mut answer = obj! {
            "ok" => true,
            "file" => &file,
            "name" => name,
            "attachmentsDir" => format!("{file}.attachments"),
            "attachmentCount" => copier.total(),
            "attachmentCopies" => copier.counts(),
            "rotated" => rotated,
            "sqliteCount" => summary.get("sqliteCount").cloned(),
            "oldestBackupAt" => summary.get("oldestBackupAt").cloned(),
        };
        if missing.count > 0 {
            answer.set("missingAttachments", missing.listed());
            answer.set("warning", missing.message());
        }
        Ok(answer)
    }

    fn remove_backup(&self, name: &str) -> Result<()> {
        let file = node::join(&self.backup_dir, name);
        node::remove(&file)?;
        node::remove_all(&format!("{file}.attachments"))?;
        node::remove(&format!("{file}.missing.json"))
    }

    // ---- choosing one ----

    pub fn list_backups(&mut self) -> Result<Obj> {
        self.ensure()?;
        let tag = self.database_tag();
        let backups = backup_names::databases(&node::read_dir(&self.backup_dir)?);
        let described = backups.iter().map(|backup| {
            let file = node::join(&self.backup_dir, &backup.name);
            Value::Obj(obj! {
                "name" => &backup.name,
                "at" => backup.at,
                "reason" => &backup.reason,
                "mine" => backup_names::is_own(backup, &tag),
                "size" => std::fs::metadata(&file).map_or(0, |meta| meta.len()) as i64,
                "hasAttachments" => node::exists(&format!("{file}.attachments")),
                "missingAttachments" => missing_count(&file),
            })
        });
        Ok(obj! {
            "ok" => true,
            "dir" => &self.backup_dir,
            "isDefault" => self.backup_dir == self.paths.default_backup_dir,
            "storageMode" => self.mode,
            "storageError" => &self.error,
            "backups" => described.collect::<Vec<_>>(),
        })
    }

    /// The backup of this name in the folder.
    pub fn find_backup(&self, name: &JsStr) -> Result<(String, BackupName)> {
        let backup = name.as_str().and_then(backup_names::parse).filter(|backup| backup.name.ends_with(".sqlite"));
        let backup = backup.ok_or_else(|| http_error(400, "备份文件名不对"))?;
        let file = node::join(&self.backup_dir, &backup.name);
        if node::is_file(&file) { Ok((file, backup)) } else { Err(http_error(404, "找不到这份备份，可能已被轮转删除或移走")) }
    }

    /// What a backup holds next to what is there now.
    pub fn preview_backup(&mut self, name: &JsStr) -> Result<Obj> {
        self.ensure()?;
        let (file, backup) = self.find_backup(name)?;
        let db = open_backup(&file)?;
        let data_of = |state: &Obj| state.get("data").and_then(Value::as_obj).cloned().unwrap_or_default();
        let then = data_of(&self.read_state(&db)?);
        let now = match self.open_database() {
            Ok(current) => Some((current, data_of(&self.current_state()?))),
            Err(_) => None,
        };
        Ok(obj! {
            "ok" => true,
            "name" => &backup.name,
            "at" => backup.at,
            "reason" => &backup.reason,
            "counts" => counts_in(&db, &then),
            "current" => now.as_ref().map(|(current, data)| counts_in(current, data)),
            "diff" => now.as_ref().map(|(_, data)| diff_states(data, &then)),
            "hasAttachments" => node::exists(&format!("{file}.attachments")),
            "missingAttachments" => missing_count(&file),
            "storageMode" => self.mode,
            "storageError" => &self.error,
        })
    }
}
