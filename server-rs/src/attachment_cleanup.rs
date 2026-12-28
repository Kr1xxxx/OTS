//! Pictures nobody uses any more (attachment-cleanup.js, server.js).
//!
//! - Files no order and no backup refers to go when the program starts, once they are a day old. Not while it runs: a picture
//!   pasted into a form that is not saved yet belongs to nobody either.
//! - Old originals that were replaced by their compressed copy (user rule 2026-11-18) go right away, from the folder and
//!   from every backup's. The page compresses images saved before V3.144 in the background: the order keeps the attachment,
//!   with the same name and time, and points it at a new compressed file. An attachment the user deleted, or the images of an
//!   order deleted for good, have no such successor and stay in the backups.
use crate::attachments::Refs;
use crate::backup_names;
use crate::db::Db;
use crate::error::Result;
use crate::file_store::read_json;
use crate::js::{JsStr, Maybe, Obj, Value, date, json};
use crate::node;
use crate::state::BUCKETS;
use crate::storage::{SharedStorage, Storage};
use indexmap::IndexSet;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

const UNUSED_FOR_MS: i64 = date::DAY_MS;

fn orders_of(data: &Obj) -> impl Iterator<Item = &Value> {
    BUCKETS.into_iter().flat_map(|bucket| data.get(bucket).items())
}

fn local_url<'a>(item: &'a Value, name: &str) -> Option<&'a JsStr> {
    item.get(name).and_then(Value::as_str).filter(|url| url.bytes().starts_with(b"/attachments/"))
}

/// Name and time tell the attachments of an order apart.
fn key_of(item: &Value) -> Option<(&JsStr, &JsStr)> {
    let text = |name: &str| item.get(name).and_then(Value::as_str).filter(|text| !text.is_empty());
    Some((text("name")?, text("time")?))
}

/// The compressed attachments of the current orders: order, name and time, and the file they point at.
type Successors<'a> = HashMap<(JsStr, &'a JsStr, &'a JsStr), &'a JsStr>;

fn attachments_of(order: &Value) -> impl Iterator<Item = (JsStr, &Value)> {
    let id = order.get("id").filter(|id| **id != Value::Null).map(Value::to_js_string);
    id.into_iter().flat_map(|id| order.get("attachments").items().iter().map(move |item| (id.clone(), item)))
}

pub fn compressed_successors<'a>(orders: impl Iterator<Item = &'a Value>) -> Successors<'a> {
    let compressed = orders.flat_map(attachments_of).filter(|(_, item)| item.get("compressed") == Some(&Value::Bool(true)));
    compressed.filter_map(|(id, item)| key_of(item).zip(local_url(item, "fileUrl")).map(|((name, time), url)| ((id, name, time), url))).collect()
}

/// The addresses of originals in a backup that the current orders replaced with a compressed copy. An attachment of the backup
/// counts as replaced when it is a local file that was never compressed, and the same order still exists and has an attachment
/// with the same name and time, compressed, pointing at another file.
pub fn replaced_originals<'a>(successors: &Successors, backup_orders: impl Iterator<Item = &'a Value>) -> IndexSet<JsStr> {
    let mut urls = IndexSet::new();
    for (id, item) in backup_orders.flat_map(attachments_of) {
        let (Some((name, time)), Some(url)) = (key_of(item), local_url(item, "fileUrl")) else { continue };
        if item.get("compressed").truthy() || item.get("optimized").truthy() || successors.get(&(id, name, time)).is_none_or(|now| *now == url) {
            continue;
        }
        urls.extend([Some(url), local_url(item, "thumbUrl")].into_iter().flatten().cloned());
    }
    urls
}

/// Deletes the empty folders under one.
fn remove_empty_dirs(dir: &str) -> Result<()> {
    for name in node::read_dir(dir)? {
        let inside = node::join(dir, &name);
        if std::fs::symlink_metadata(&inside).is_ok_and(|meta| meta.is_dir()) {
            remove_empty_dirs(&inside)?;
            // Refused for a folder with something in it.
            let _ = std::fs::remove_dir(&inside);
        }
    }
    Ok(())
}

/// Deletes the files nobody refers to and that are old enough.
fn remove_unused(dir: &str, refs: &Refs, now: i64) -> Result<()> {
    for name in node::read_dir(dir)? {
        let target = node::join(dir, &name);
        if std::fs::symlink_metadata(&target).is_ok_and(|meta| meta.is_dir()) {
            remove_unused(&target, refs, now)?;
        } else if !refs.contains(&target) && node::mtime_ms(&target).is_some_and(|at| now - at >= UNUSED_FOR_MS) {
            let _ = std::fs::remove_file(&target);
        }
    }
    Ok(())
}

impl Storage {
    fn backup_files(&self) -> Result<Vec<String>> {
        let names = node::read_dir(&self.backup_dir)?;
        Ok(names.iter().filter(|name| backup_names::is_backup(name)).map(|name| node::join(&self.backup_dir, name)).collect())
    }

    /// Everything the current data and the backups refer to. A backup that cannot be read is an error: nobody knows what it
    /// needs.
    pub fn retained_refs(&self, state: &Obj) -> Result<Refs> {
        let mut refs = Refs::new();
        self.attachments().collect_from(state, &mut refs);
        for file in self.backup_files()? {
            refs.extend(self.backup_refs(&file)?);
        }
        Ok(refs)
    }

    /// What a backup refers to.
    pub fn backup_refs(&self, file: &str) -> Result<Refs> {
        let attachments = self.attachments();
        let mut refs = Refs::new();
        if file.ends_with(".json") {
            attachments.collect(&read_json(file)?, &mut refs);
            return Ok(refs);
        }
        let backup = Db::open_read_only(file)?;
        for table in ["orders", "customers", "tracking_lookups", "app_state"] {
            if backup.has_table(table)? {
                for row in backup.all(&format!("SELECT data_json FROM {table}"), &[])? {
                    attachments.collect(&json::parse(&row.get("data_json").text_or_empty())?, &mut refs);
                }
            }
        }
        Ok(refs)
    }

    fn remove_replaced_originals(&self, state: &Obj) -> Result<usize> {
        let data = state.get("data").and_then(Value::as_obj).unwrap_or(state);
        let successors = compressed_successors(orders_of(data));
        if successors.is_empty() || !node::exists(&self.backup_dir) {
            return Ok(0);
        }
        let files = self.backup_files()?;
        let mut urls = IndexSet::new();
        // A backup that cannot be read stops the whole round: nobody knows which of its pictures were replaced.
        for file in &files {
            let orders: Vec<Value> = if file.ends_with(".json") {
                let payload = read_json(file)?;
                let data = payload.get("data").or_none().unwrap_or(&payload);
                data.as_obj().map(|data| orders_of(data).cloned().collect()).unwrap_or_default()
            } else {
                let backup = Db::open_read_only(file)?;
                let rows = if backup.has_table("orders")? { backup.all("SELECT data_json FROM orders", &[])? } else { Vec::new() };
                rows.iter().map(|row| json::parse(&row.get("data_json").text_or_empty())).collect::<std::result::Result<_, _>>()?
            };
            urls.extend(replaced_originals(&successors, orders.iter()));
        }
        let attachments = self.attachments();
        let mut in_use = Refs::new();
        attachments.collect_from(state, &mut in_use);
        let own: Vec<String> = files.iter().map(|file| format!("{file}.attachments")).filter(|dir| node::exists(dir)).collect();
        let mut removed = 0;
        for target in urls.iter().filter_map(|url| attachments.target(url).ok()).filter(|target| !in_use.contains(target)) {
            let relative = node::relative(&attachments.root, &target);
            let copies = std::iter::once(&attachments.root).chain(&own).map(|folder| node::join(folder, &relative));
            removed += copies.filter(|copy| std::fs::remove_file(copy).is_ok()).count();
        }
        own.iter().try_for_each(|dir| remove_empty_dirs(dir))?;
        Ok(removed)
    }

    /// At the start: everything nobody uses, and the replaced originals.
    pub fn clean_up_attachments(&mut self) -> Result<()> {
        self.ensure()?;
        let Ok(state) = self.current_state() else { return Ok(()) };
        let Ok(refs) = self.retained_refs(&state) else { return Ok(()) };
        if let Err(error) = self.remove_replaced_originals(&state) {
            crate::log!("Replaced originals kept: {}", error.message);
        }
        let root = self.attachments().root;
        remove_unused(&root, &refs, date::now_ms())?;
        remove_empty_dirs(&root)
    }

    fn clean_up_replaced_originals(&mut self) -> Result<()> {
        self.ensure()?;
        let Ok(state) = self.current_state() else { return Ok(()) };
        self.remove_replaced_originals(&state).map(|_| ())
    }

    /// Deletes the files behind these addresses unless something still refers to them. Returns how many.
    pub fn delete_attachments(&mut self, urls: &[Value]) -> Result<usize> {
        self.ensure()?;
        let kept = self.retained_refs(&self.current_state()?)?;
        let attachments = self.attachments();
        let targets: HashSet<String> = urls.iter().filter_map(|url| attachments.target(&Some(url).text_or_empty()).ok()).filter(|target| !kept.contains(target)).collect();
        Ok(targets.iter().filter(|target| node::exists(target) && std::fs::remove_file(target).is_ok()).count())
    }
}

/// A round of cleaning a little after a save: reading the backups takes a moment, and nobody should wait for it. Several saves
/// in a row get one round, and between two rounds there are some minutes.
pub struct CleanupAfterSave {
    storage: SharedStorage,
    delay_ms: i64,
    gap_ms: i64,
    run: Mutex<Run>,
}

#[derive(Default)]
struct Run {
    waiting: bool,
    last_at: i64,
}

impl CleanupAfterSave {
    pub fn from_env(storage: SharedStorage) -> CleanupAfterSave {
        // Both are for the tests.
        let set = |name: &str, usual: i64| match std::env::var(name) {
            Ok(text) => Some(crate::js::number::string_to_number(&text)).filter(|number| *number > 0.0).map_or(0, |number| number as i64),
            Err(_) => usual,
        };
        CleanupAfterSave {
            storage,
            delay_ms: set("TRADE_ATTACHMENT_CLEANUP_DELAY_MS", 10_000),
            gap_ms: set("TRADE_ATTACHMENT_CLEANUP_GAP_MS", 5 * 60 * 1000),
            run: Mutex::default(),
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, Run> {
        self.run.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn schedule(self: &std::sync::Arc<Self>) {
        let mut run = self.state();
        if run.waiting {
            return;
        }
        run.waiting = true;
        let until_next = if run.last_at > 0 { run.last_at + self.gap_ms - date::now_ms() } else { 0 };
        let wait = Duration::from_millis(self.delay_ms.max(until_next) as u64);
        let this = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(wait);
            *this.state() = Run { waiting: false, last_at: date::now_ms() };
            if let Err(error) = this.storage.lock().clean_up_replaced_originals() {
                crate::log!("Attachment cleanup skipped: {}", error.message);
            }
        });
    }
}
