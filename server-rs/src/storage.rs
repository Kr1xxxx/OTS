//! The data folder and the database: opening them, and what the server keeps in memory about them (server.js).
use crate::attachments::Attachments;
use crate::db::Db;
use crate::error::{Error, Result, http_error};
use crate::file_store::{atomic_write, read_json, verify_storage_marker};
use crate::js::{Maybe, Obj, Value, date, json, number};
use crate::state::{self, Save};
use crate::{backup_names, customer_ids, node, obj};
use std::sync::{Arc, Mutex, MutexGuard};

const INTEGRITY_CACHE_MS: i64 = 5 * 60 * 1000;

const SCHEMA: &str = include_str!("sql/main.sql");

/// The data folder: the one of the environment, or the usual one.
pub fn support_dir() -> String {
    let set = std::env::var_os("TRADE_APP_DATA_DIR").map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default();
    if set.is_empty() { node::join(&node::home_dir(), "Library/Application Support/TradeOrderSystem") } else { set }
}

/// Where everything lies.
#[derive(Clone)]
pub struct Paths {
    pub support_dir: String,
    pub default_backup_dir: String,
    pub backup_settings: String,
    pub backup_meta: String,
    pub attachments_dir: String,
    /// The data of versions before SQLite.
    pub data_file: String,
    pub database_file: String,
    pub migration_archive_dir: String,
    pub secrets_dir: String,
    pub ui_prefs: String,
    pub daily_brief: String,
    pub feishu_settings: String,
    pub storage_marker: String,
    pub migration_error: String,
    pub pending_restore: String,
    pub committed_restore: String,
    /// Data a build may bring along for its first start.
    pub seed_data_file: String,
}

impl Paths {
    pub fn new(support_dir: &str, resources_dir: &str) -> Paths {
        let inside = |name: &str| node::join(support_dir, name);
        Paths {
            support_dir: support_dir.into(),
            default_backup_dir: inside("backups"),
            backup_settings: inside("backup-settings.json"),
            backup_meta: inside("backup-meta.json"),
            attachments_dir: inside("attachments"),
            data_file: inside("trade-order-data.json"),
            database_file: inside("trade-order-system.sqlite"),
            migration_archive_dir: inside("migration-archive"),
            secrets_dir: inside("secrets"),
            ui_prefs: inside("ui-prefs.json"),
            daily_brief: inside("daily-brief.json"),
            feishu_settings: inside("feishu-settings.json"),
            storage_marker: inside("sqlite-storage.json"),
            migration_error: inside("migration-error.json"),
            pending_restore: inside("restore-pending.json"),
            committed_restore: inside("restore-committed.json"),
            seed_data_file: node::join(resources_dir, "trade-order-data.json"),
        }
    }
}

#[derive(Clone)]
pub struct Integrity {
    pub ok: bool,
    pub message: String,
    checked_at: i64,
}

impl Integrity {
    fn unavailable(message: &str) -> Integrity {
        Integrity { ok: false, message: message.into(), checked_at: 0 }
    }
}

/// One of these exists, behind one lock. A route holds the lock while it works and gives it back before it waits for the
/// network: requests are handled one after the other exactly where Node did, between two awaits.
pub struct Storage {
    pub paths: Paths,
    pub database: Option<Db>,
    /// `initializing`, `sqlite` or `error`
    pub mode: &'static str,
    pub error: String,
    pub(crate) revision: f64,
    pub(crate) integrity: Option<Integrity>,
    pub backup_dir: String,
    pub backup_dir_error: String,
    backup_settings_loaded: bool,
    /// The stores that have made their tables in this database.
    prepared: Vec<&'static str>,
}

/// The storage as everything that runs at the same time shares it.
#[derive(Clone)]
pub struct SharedStorage(Arc<Mutex<Storage>>);

impl SharedStorage {
    pub fn new(storage: Storage) -> SharedStorage {
        SharedStorage(Arc::new(Mutex::new(storage)))
    }

    pub fn lock(&self) -> MutexGuard<'_, Storage> {
        self.0.lock().unwrap_or_else(|poisoned| {
            // A request ended in the middle of something. What it had not committed is taken back.
            self.0.clear_poison();
            let storage = poisoned.into_inner();
            if let Some(database) = &storage.database {
                database.leave_transaction();
            }
            storage
        })
    }
}

impl Storage {
    pub fn new(paths: Paths) -> Storage {
        Storage {
            backup_dir: paths.default_backup_dir.clone(),
            paths,
            database: None,
            mode: "initializing",
            error: String::new(),
            revision: 0.0,
            integrity: None,
            backup_dir_error: String::new(),
            backup_settings_loaded: false,
            prepared: Vec::new(),
        }
    }

    // ---- folders ----

    /// The backup folder can be another one (iCloud Drive, say). While it is out of reach this run uses the usual one and
    /// tells the page why.
    fn load_backup_settings(&mut self) {
        if self.backup_settings_loaded {
            return;
        }
        self.backup_settings_loaded = true;
        if !node::exists(&self.paths.backup_settings) {
            return;
        }
        match read_json(&self.paths.backup_settings) {
            Ok(saved) => {
                let dir = saved.get("backupDir").text_or_empty().trim().to_string();
                if dir.starts_with('/') {
                    self.backup_dir = node::resolve("/", &dir);
                }
            }
            Err(error) => self.backup_dir_error = error.message.to_string(),
        }
    }

    pub(crate) fn prepare_backup_dir(&mut self) -> Result<()> {
        if self.backup_dir != self.paths.default_backup_dir {
            match node::mkdir_all(&self.backup_dir).and_then(|()| node::check_writable(&self.backup_dir)) {
                Ok(()) => self.backup_dir_error.clear(),
                Err(error) => {
                    self.backup_dir_error = error.message.to_string();
                    self.backup_dir = self.paths.default_backup_dir.clone();
                }
            }
        }
        node::mkdir_all(&self.backup_dir)
    }

    pub fn ensure(&mut self) -> Result<()> {
        self.load_backup_settings();
        self.prepare_backup_dir()?;
        let paths = &self.paths;
        for dir in [&paths.attachments_dir, &paths.migration_archive_dir, &paths.secrets_dir] {
            node::mkdir_all(dir)?;
        }
        for dir in [&paths.support_dir, &paths.attachments_dir, &paths.migration_archive_dir, &paths.secrets_dir] {
            let _ = node::chmod(dir, 0o700);
        }
        // A folder the person chose keeps its permissions: it may be shared.
        if self.backup_dir == paths.default_backup_dir {
            let _ = node::chmod(&self.backup_dir, 0o700);
        }
        Ok(())
    }

    // ---- metadata ----

    /// What `metadata` holds under a key, `""` for nothing.
    pub fn metadata(&self, key: &str) -> Result<String> {
        self.metadata_or(key, "")
    }

    pub(crate) fn metadata_or(&self, key: &str, fallback: &str) -> Result<String> {
        let Some(database) = &self.database else { return Ok(fallback.into()) };
        let row = database.get("SELECT value FROM metadata WHERE key = ?", &[key.into()])?;
        Ok(row.map_or(fallback.into(), |row| row.get("value").map(Value::to_js_string).unwrap_or_default().to_string()))
    }

    pub fn set_metadata(&self, key: &str, value: &str) -> Result<()> {
        let sql = "INSERT INTO metadata(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
        self.database()?.run(sql, &[key.into(), value.into()])?;
        Ok(())
    }

    pub fn database(&self) -> Result<&Db> {
        self.database.as_ref().ok_or_else(|| Error::new("SQLite database is not available"))
    }

    /// The database when it is in use, or why it is not.
    pub fn open_database(&self) -> Result<&Db> {
        let reason = if self.error.is_empty() { "storage unavailable" } else { &self.error };
        self.database.as_ref().filter(|_| self.mode == "sqlite").ok_or_else(|| Error::new(reason))
    }

    pub fn attachments(&self) -> Attachments {
        Attachments::new(&self.paths.attachments_dir)
    }

    /// The database for a store of its own tables, which are made on the first request. name: what the page calls it.
    pub fn store(&mut self, name: &'static str, prepare: fn(&Db) -> Result<()>) -> Result<&Db> {
        let Some(database) = self.database.as_ref().filter(|_| self.mode == "sqlite") else {
            return Err(http_error(503, format!("{name}数据库暂不可用")));
        };
        if !self.prepared.contains(&name) {
            prepare(database)?;
            self.prepared.push(name);
        }
        Ok(database)
    }

    // ---- opening ----

    /// Opens the database and leaves the reason in `error` when it cannot.
    pub fn initialize(&mut self) -> Result<()> {
        self.ensure()?;
        if let Err(error) = self.undo_restore() {
            self.fail(&format!("无法完成上次备份恢复：{}", error.message));
            return Ok(());
        }
        self.clean_up_restore();
        let existed = node::exists(&self.paths.database_file);
        if !existed && self.has_prior_sqlite_evidence() {
            self.fail("SQLite database is missing; automatic recovery from legacy JSON is disabled");
            // A first start that failed leaves its reason here: show that and not only the general sentence.
            if let Some(message) = read_json(&self.paths.migration_error).ok().as_ref().and_then(|last| last.get("message")).or_none() {
                self.error = format!("{} (last migration error: {})", self.error, message.to_js_string());
            }
            return Ok(());
        }
        if let Err(error) = self.open() {
            let initialized = self.metadata("initialized").is_ok_and(|value| !value.is_empty());
            self.database = None;
            self.fail(&error.message.to_utf8());
            if !existed && node::exists(&self.paths.database_file) {
                self.set_failed_database_aside(initialized);
            }
        }
        Ok(())
    }

    pub(crate) fn fail(&mut self, message: &str) {
        self.mode = "error";
        self.error = message.into();
    }

    fn has_prior_sqlite_evidence(&self) -> bool {
        let any = |dir: &str, test: &dyn Fn(&str) -> bool| node::read_dir(dir).map(|names| names.iter().any(|name| test(name)));
        node::exists(&self.paths.storage_marker)
            || (|| -> Result<bool> {
                Ok(any(&self.backup_dir, &|name| backup_names::is_backup(name) && name.ends_with(".sqlite"))?
                    || any(&self.paths.migration_archive_dir, &|name| name.ends_with(".json"))?
                    || any(&self.paths.support_dir, &|name| name.starts_with("trade-order-system.sqlite.failed-"))?)
            })()
            .unwrap_or(false)
    }

    /// Opens the file and brings its tables up to date. Those of the stores follow when they are asked for.
    pub(crate) fn open_file(&mut self) -> Result<()> {
        self.prepared.clear();
        self.database = Some(Db::open(&self.paths.database_file)?);
        self.create_schema()
    }

    fn open(&mut self) -> Result<()> {
        self.open_file()?;
        if self.metadata("initialized")?.is_empty() {
            self.first_start()?;
        }
        self.require_integrity()?;
        verify_storage_marker(&self.paths.storage_marker, &self.metadata("database_id")?, false)?;
        self.write_storage_marker()?;
        self.revision = number::string_to_number(&self.metadata_or("revision", "0")?);
        self.mode = "sqlite";
        self.error.clear();
        let _ = node::chmod(&self.paths.database_file, 0o600);
        self.give_customers_ids(true);
        Ok(())
    }

    /// A database from before customers had ids gets them once: a full backup first, then every profile and order in one
    /// transaction. When the backup cannot be made nothing is changed and the next start tries again; until then renames are
    /// read the old way. with_backup: a restore has just made its own.
    pub(crate) fn give_customers_ids(&mut self, with_backup: bool) {
        let mut give = || -> Result<()> {
            if !customer_ids::database_needs_ids(self.open_database()?)? {
                return Ok(());
            }
            if with_backup {
                let backup = self.create_backup("migrate", false)?;
                if !backup.get("ok").truthy() {
                    return Err(Error::new(backup.get("message").text_or_empty()));
                }
            }
            let next = number::string_to_number(&self.metadata_or("revision", "0")?) + 1.0;
            customer_ids::fill_in_database(self.open_database()?, || self.set_metadata("revision", &number::number_to_string(next)))?;
            self.revision = next;
            Ok(())
        };
        if let Err(error) = give() {
            crate::log!("Customer ids were not added, the data is unchanged: {}", error.message);
        }
    }

    fn create_schema(&self) -> Result<()> {
        let database = self.database()?;
        database.exec(SCHEMA)?;
        let text = "TEXT NOT NULL DEFAULT ''";
        database.add_missing_columns("notification_deliveries", &[("error_kind", text), ("sent_fields", text)])?;
        Ok(())
    }

    /// Fills a new database from the JSON file of older versions, or from the sample data the app brings along.
    fn first_start(&mut self) -> Result<()> {
        let own = self.paths.data_file.clone();
        let source = [&own, &self.paths.seed_data_file].into_iter().find(|file| node::exists(file)).cloned();
        let mut data = state::normalize(source.as_deref().map_or_else(|| Ok(state::empty()), read_json)?)?;
        customer_ids::fill(&mut data.data);
        let written = self.write_state(data, &Save { migration: true, ..Save::default() })?;
        // Kept only once the data is in SQLite: a copy left behind by a start that failed would look like the trace of an
        // earlier database, and the next start would refuse to try again.
        let archive = if source.as_ref() == Some(&own) {
            let archive = node::join(&self.paths.migration_archive_dir, &format!("trade-order-data-before-sqlite-{}.json", backup_names::timestamp()));
            node::copy(&own, &archive)?;
            let _ = node::chmod(&archive, 0o600);
            archive
        } else {
            String::new()
        };
        self.set_metadata("initialized", "1")?;
        self.set_metadata("migration_source", source.as_deref().unwrap_or("empty"))?;
        self.set_metadata("migration_archive", &archive)?;
        self.set_metadata("migration_counts", &written.get("counts").map(json::stringify).unwrap_or_default())
    }

    pub(crate) fn write_storage_marker(&self) -> Result<()> {
        let mut database_id = self.metadata("database_id")?;
        if database_id.is_empty() {
            database_id = node::random_uuid();
            self.set_metadata("database_id", &database_id)?;
        }
        let current = read_json(&self.paths.storage_marker).unwrap_or(Value::Null);
        let initialized_at = current.get("initializedAt").or_none().cloned().unwrap_or_else(|| date::now_iso().into());
        let marker = obj! { "databaseId" => database_id, "initializedAt" => initialized_at, "lastOpenedAt" => date::now_iso() };
        atomic_write(&self.paths.storage_marker, json::stringify_pretty(&marker.into()).as_bytes())
    }

    /// A database this start made and could not use. Finished once, it is kept under another name; never finished, nothing in
    /// it is worth keeping, and without it the next start tries again from the JSON file.
    fn set_failed_database_aside(&self, initialized: bool) {
        let file = &self.paths.database_file;
        if initialized {
            let _ = node::rename(file, &format!("{file}.failed-{}", backup_names::timestamp()));
            return;
        }
        for suffix in ["", "-wal", "-shm"] {
            let _ = node::remove(&format!("{file}{suffix}"));
        }
        let report = obj! { "at" => date::now_iso(), "message" => &self.error };
        let _ = atomic_write(&self.paths.migration_error, json::stringify_pretty(&report.into()).as_bytes());
    }

    // ---- state ----

    fn check_integrity(&mut self) -> Result<Integrity> {
        let Some(database) = &self.database else {
            return Ok(Integrity::unavailable(if self.error.is_empty() { "SQLite unavailable" } else { &self.error }));
        };
        let row = database.get("PRAGMA integrity_check", &[])?;
        let message = row.as_ref().and_then(|row| row.get("integrity_check")).or_none().map_or("unknown".into(), |value| value.to_js_string().to_string());
        let integrity = Integrity { ok: message == "ok", message, checked_at: date::now_ms() };
        self.integrity = Some(integrity.clone());
        Ok(integrity)
    }

    pub(crate) fn require_integrity(&mut self) -> Result<()> {
        let integrity = self.check_integrity()?;
        if integrity.ok { Ok(()) } else { Err(Error::new(format!("SQLite integrity check failed: {}", integrity.message))) }
    }

    /// A full check reads every page of the database, so a health question takes a recent answer.
    pub fn recent_integrity(&mut self) -> Result<Integrity> {
        match &self.integrity {
            Some(last) if self.database.is_some() && date::now_ms() - last.checked_at < INTEGRITY_CACHE_MS => Ok(last.clone()),
            _ => self.check_integrity(),
        }
    }

    /// The revision in the database counts, not the one in memory: another process may have written to the same folder, and
    /// a page that got the old number could never save again.
    pub fn current_revision(&mut self) -> f64 {
        if self.mode == "sqlite" && self.database.is_some() {
            let stored = self.metadata_or("revision", &number::number_to_string(self.revision)).map(|text| number::string_to_number(&text));
            if let Ok(revision) = stored && number::is_safe_integer(revision) {
                self.revision = revision;
            }
        }
        self.revision
    }

    pub fn counts(&self) -> Result<Obj> {
        let database = self.database()?;
        let mut counts = obj! { "orders" => 0, "trashOrders" => 0, "deletedOrders" => 0 };
        for row in database.all("SELECT bucket, COUNT(*) AS count FROM orders GROUP BY bucket", &[])? {
            counts.set(row.get("bucket").text_or_empty(), row.get("count").number());
        }
        counts.set("customers", database.count("SELECT COUNT(*) AS count FROM customers")?);
        counts.set("trackingLookups", database.count("SELECT COUNT(*) AS count FROM tracking_lookups")?);
        Ok(counts)
    }

    /// Everything in the WAL goes into the database file, then it is closed.
    pub fn shut_down(&mut self) -> Result<()> {
        let Some(database) = self.database.take() else { return Ok(()) };
        let checkpoint = database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        checkpoint.and(database.close())
    }
}
