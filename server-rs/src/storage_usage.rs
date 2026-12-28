//! 设置 › 数据管理 › 占用空间: how much of this Mac's disk the app, the pictures, the backups, the database and the caches take
//! (storage-usage.js).
//!
//! What counts is the space a file occupies, not its nominal size. The attachment folders of the backups share their blocks with
//! attachments/ (APFS clones or links, see backup_attachments.rs), which Finder counts again for each; here they count once:
//! - links: the same file only the first time.
//! - clones: on the same disk, under the same relative path, with the same size and time (clones and copies carry the time of
//!   the original) it is taken for shared with the original. When the original is gone, the first copy counts as a backup's
//!   and the later ones as shared with it.
//!
//! What was left out is in `sharedBytes`: it explains to the person why Finder shows more.
use crate::attachments::Refs;
use crate::backup_attachments::is_same;
use crate::backup_names::is_backup;
use crate::error::Result;
use crate::js::{JsStr, Maybe, Obj, Value, date};
use crate::state::BUCKETS;
use crate::storage::Storage;
use crate::{node, obj};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};
use std::fs::Metadata;
use std::os::unix::fs::MetadataExt;

/// How many orders the page lists.
const TOP: usize = 3;

/// The pictures one order refers to, with the small ones. Everything that belongs to no order comes under no label.
#[derive(Default)]
pub struct Owner {
    pub label: JsStr,
    pub files: Refs,
}

/// What to measure. Reading the folders takes a while; nobody has to hold the database for it.
#[derive(Default)]
pub struct Usage {
    pub app_dir: String,
    pub runtime: String,
    pub support_dir: String,
    pub attachments_dir: String,
    pub database_file: String,
    pub backup_dir: String,
    pub is_default: bool,
    pub cache_dirs: Vec<String>,
    pub owners: Vec<Owner>,
    pub thumbs: HashSet<String>,
}

fn about(file: &str) -> Option<Metadata> {
    std::fs::symlink_metadata(file).ok()
}

fn disk_bytes(file: &Metadata) -> u64 {
    file.blocks() * 512
}

/// Every plain file under a folder. Links are not followed: what counts is what this folder itself takes.
fn walk(dir: &str, skip: &dyn Fn(&str) -> bool, visit: &mut dyn FnMut(&str, &Metadata)) {
    for name in node::read_dir(dir).unwrap_or_default() {
        let file = node::join(dir, &name);
        if skip(&file) {
            continue;
        }
        match about(&file) {
            Some(meta) if meta.is_dir() => walk(&file, skip, visit),
            Some(meta) if meta.is_file() => visit(&file, &meta),
            _ => {}
        }
    }
}

fn folder_bytes(dir: &str, skip: &dyn Fn(&str) -> bool) -> u64 {
    let mut bytes = 0;
    walk(dir, skip, &mut |_, meta| bytes += disk_bytes(meta));
    bytes
}

fn number(bytes: u64) -> f64 {
    bytes as f64
}

impl Storage {
    pub fn usage(&mut self, resources_dir: &str, bundle_id: &str) -> Result<Usage> {
        self.ensure()?;
        let state = self.current_state().unwrap_or_default();
        let mut data = state.get("data").and_then(Value::as_obj).cloned().unwrap_or_default();
        let attachments = self.attachments();
        let mut thumbs = HashSet::new();
        let mut owners = Vec::new();
        for bucket in BUCKETS {
            for order in data.remove(bucket).as_ref().items() {
                let mut files = Refs::new();
                attachments.collect(order, &mut files);
                attachments.collect_thumbs(order, &mut thumbs);
                let label = order.get("num").text_or_empty().trim();
                owners.push(Owner { label: if label.is_empty() { "未编号订单".into() } else { label }, files });
            }
        }
        // Customers and looked-up shipments: in use as well, though no order lists them.
        let mut files = Refs::new();
        attachments.collect_from(&data, &mut files);
        attachments.collect_thumbs(&data.into(), &mut thumbs);
        owners.push(Owner { label: JsStr::new(), files });

        // Only the app this program runs in: beside a development build lies another one.
        let program = std::env::current_exe().map(|file| file.to_string_lossy().into_owned()).unwrap_or_default();
        let bundle = resources_dir.strip_suffix("/Contents/Resources").filter(|dir| dir.ends_with(".app"));
        let app_dir = bundle.filter(|dir| program.starts_with(&format!("{dir}/"))).unwrap_or_default().to_string();
        let library = node::join(&node::home_dir(), "Library");
        let caches = ["Caches", "WebKit", "HTTPStorages"].map(|name| format!("{library}/{name}/{bundle_id}"));
        let cookies = format!("{library}/HTTPStorages/{bundle_id}.binarycookies");
        Ok(Usage {
            app_dir,
            runtime: program,
            support_dir: self.paths.support_dir.clone(),
            attachments_dir: self.paths.attachments_dir.clone(),
            database_file: self.paths.database_file.clone(),
            backup_dir: self.backup_dir.clone(),
            is_default: self.backup_dir == self.paths.default_backup_dir,
            cache_dirs: if cfg!(target_os = "macos") { caches.into_iter().chain([cookies]).collect() } else { Vec::new() },
            owners,
            thumbs,
        })
    }
}

impl Usage {
    pub fn measure(&self) -> Obj {
        let measured_at = date::now_ms();
        let everything = |_: &str| false;
        let app_bytes = folder_bytes(&self.app_dir, &everything);
        let app = (!self.app_dir.is_empty() && node::exists(&self.app_dir)).then(|| {
            obj! { "bytes" => number(app_bytes), "runtime" => number(about(&self.runtime).map_or(0, |file| disk_bytes(&file))), "dir" => &self.app_dir }
        });
        let database_files = ["", "-wal", "-shm"].map(|suffix| format!("{}{suffix}", self.database_file));
        let database: u64 = database_files.iter().filter_map(|file| about(file)).map(|file| disk_bytes(&file)).sum();

        let mut live: IndexMap<String, Metadata> = IndexMap::new();
        walk(&self.attachments_dir, &everything, &mut |file, meta| {
            live.insert(node::relative(&self.attachments_dir, file), meta.clone());
        });
        let (attachments_bytes, attachments) = self.attachments(&live);
        let (backups_bytes, other_disk, backups) = self.backups(&live);
        let cache_bytes = |dir: &String| about(dir).map_or(0, |meta| if meta.is_dir() { folder_bytes(dir, &everything) } else { disk_bytes(&meta) });
        let caches: u64 = self.cache_dirs.iter().map(cache_bytes).sum();
        let measured = |file: &str| file == self.attachments_dir || file == self.backup_dir || database_files.iter().any(|known| known == file);
        let other = folder_bytes(&self.support_dir, &measured);
        let app_bytes = if app.is_some() { app_bytes } else { 0 };
        let total = app_bytes + database + attachments_bytes + if other_disk { 0 } else { backups_bytes } + caches + other;
        obj! {
            "ok" => true,
            "measuredAt" => measured_at,
            "app" => app,
            "database" => obj! { "bytes" => number(database) },
            "attachments" => attachments,
            "backups" => backups,
            "caches" => obj! { "bytes" => number(caches) },
            "other" => obj! { "bytes" => number(other) },
            "total" => number(total),
        }
    }

    /// The pictures: those of the current data by order, and those nobody uses (a backup still does, or they are about to be
    /// cleaned up).
    fn attachments(&self, live: &IndexMap<String, Metadata>) -> (u64, Obj) {
        let mut used = HashSet::new();
        let mut orders: Vec<(&JsStr, usize, u64)> = Vec::new();
        for owner in &self.owners {
            let (mut files, mut bytes) = (0, 0);
            for file in &owner.files {
                let Some(meta) = live.get(&node::relative(&self.attachments_dir, file)) else { continue };
                used.insert(file.as_str());
                bytes += disk_bytes(meta);
                files += usize::from(!self.thumbs.contains(file));
            }
            if bytes > 0 {
                orders.push((&owner.label, files, bytes));
            }
        }
        let (mut total, mut files, mut thumb_bytes, mut unused_bytes, mut unused_files) = (0, 0, 0, 0, 0);
        for (relative, meta) in live {
            let file = node::join(&self.attachments_dir, relative);
            let bytes = disk_bytes(meta);
            total += bytes;
            if !used.contains(file.as_str()) {
                unused_bytes += bytes;
                unused_files += 1;
            } else if self.thumbs.contains(&file) {
                thumb_bytes += bytes;
            } else {
                files += 1;
            }
        }
        let order_count = orders.len();
        orders.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(b.0)));
        let top = orders.into_iter().take(TOP).map(|(label, files, bytes)| Value::Obj(obj! { "label" => label, "files" => files, "bytes" => number(bytes) }));
        let summary = obj! {
            "bytes" => number(total),
            "files" => files,
            "thumbBytes" => number(thumb_bytes),
            "unusedBytes" => number(unused_bytes),
            "unusedFiles" => unused_files,
            "orderCount" => order_count,
            "top" => top.collect::<Vec<_>>(),
        };
        (total, summary)
    }

    /// The backups. The folder may be one the person chose, with other things in it: only what this app named counts.
    fn backups(&self, live: &IndexMap<String, Metadata>) -> (u64, bool, Obj) {
        let devices = about(&self.support_dir).zip(about(&self.backup_dir)).map(|(support, backup)| (support.dev(), backup.dev()));
        // An external disk or a network drive is no part of what this Mac's disk holds.
        let other_disk = devices.is_some_and(|(support, backup)| support != backup);
        let (mut bytes, mut shared, mut count) = (0, 0, 0);
        let mut seen_files = HashSet::new();
        let mut seen_copies: HashMap<String, Metadata> = HashMap::new();
        let own = |name: &str| is_backup(name) || name.strip_suffix(".missing.json").or_else(|| name.strip_suffix(".attachments")).is_some_and(is_backup);
        for name in node::read_dir(&self.backup_dir).unwrap_or_default().iter().filter(|name| own(name)) {
            let full = node::join(&self.backup_dir, name);
            let Some(meta) = about(&full) else { continue };
            if meta.is_file() {
                bytes += disk_bytes(&meta);
                count += usize::from(is_backup(name));
                continue;
            }
            walk(&full, &|_| false, &mut |file, meta| {
                let size = disk_bytes(meta);
                if meta.nlink() > 1 && !seen_files.insert((meta.dev(), meta.ino())) {
                    shared += size;
                    return;
                }
                let relative = node::relative(&full, file);
                let same = |known: &Metadata| known.dev() == meta.dev() && is_same(meta, known);
                if name.ends_with(".attachments") && (live.get(&relative).is_some_and(same) || seen_copies.get(&relative).is_some_and(same)) {
                    shared += size;
                    return;
                }
                seen_copies.insert(relative, meta.clone());
                bytes += size;
            });
        }
        let summary = obj! {
            "bytes" => number(bytes),
            "sharedBytes" => number(shared),
            "count" => count,
            "dir" => &self.backup_dir,
            "insideData" => node::is_inside(&self.backup_dir, &self.support_dir),
            "otherDisk" => other_disk,
            "isDefault" => self.is_default,
        };
        (bytes, other_disk, summary)
    }
}
