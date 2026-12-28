//! Fills a backup's own folder of attachments without writing again what an earlier backup already holds
//! (backup-attachments.js).
//!
//! Every backup keeps a complete folder of the files its database refers to, so one backup can be copied elsewhere or
//! restored on its own. For each file, the first of these that works:
//! 1. a clone, on the same APFS volume: it shares the blocks, yet is an independent file.
//! 2. a link to the same file in the previous backup. Backup copies are never modified (restoring copies them out, deleting a
//!    backup only removes its own names), so sharing is safe.
//! 3. a copy: the first backup on a volume, a new attachment, or a volume without links (exFAT).
use crate::error::Result;
use crate::js::Obj;
use crate::{node, obj};
use std::fs::{File, FileTimes, Metadata};
use std::os::unix::fs::MetadataExt;
use std::time::{Duration, UNIX_EPOCH};

const TIME_TOLERANCE_MS: f64 = 2000.0;

fn mtime_ms(meta: &Metadata) -> f64 {
    meta.mtime() as f64 * 1000.0 + meta.mtime_nsec() as f64 / 1e6
}

/// The same file: a copy made here carries the time of its source, and attachments are written once and never changed. Some
/// volumes round times, so they may differ by two seconds.
pub fn is_same(kept: &Metadata, source: &Metadata) -> bool {
    kept.is_file() && kept.len() == source.len() && (mtime_ms(kept) - mtime_ms(source)).abs() < TIME_TOLERANCE_MS
}

pub struct Copier {
    /// The folder of the previous backup, `""` when there is none.
    previous: String,
    can_clone: bool,
    can_link: bool,
    pub cloned: usize,
    pub linked: usize,
    pub copied: usize,
}

impl Copier {
    pub fn new(previous: String) -> Copier {
        Copier { previous, can_clone: true, can_link: true, cloned: 0, linked: 0, copied: 0 }
    }

    /// For a test of what happens on other volumes.
    pub fn without_clones(previous: String) -> Copier {
        Copier { can_clone: false, ..Copier::new(previous) }
    }

    pub fn total(&self) -> usize {
        self.cloned + self.linked + self.copied
    }

    pub fn counts(&self) -> Obj {
        obj! { "cloned" => self.cloned, "linked" => self.linked, "copied" => self.copied }
    }

    pub fn place(&mut self, source: &str, target: &str, relative: &str) -> Result<()> {
        if self.can_clone {
            if node::clone_file(source, target).and_then(|()| node::chmod(target, 0o600)).is_ok() {
                self.cloned += 1;
                return Ok(());
            }
            // This volume cannot do it: do not ask again for every file of this backup.
            self.can_clone = false;
            node::remove(target)?;
        }
        let about = std::fs::metadata(source).map_err(|error| node::system_error(&error, "stat", source))?;
        if self.can_link && !self.previous.is_empty() {
            let kept = node::join(&self.previous, relative);
            if std::fs::metadata(&kept).is_ok_and(|kept| is_same(&kept, &about)) {
                match node::link(&kept, target) {
                    Ok(()) => {
                        self.linked += 1;
                        return Ok(());
                    }
                    Err(error) => {
                        self.can_link = matches!(error.code.as_str(), "ENOENT" | "EEXIST");
                        node::remove(target)?;
                    }
                }
            }
        }
        node::copy(source, target)?;
        node::chmod(target, 0o600)?;
        let at = |seconds: i64, nanos: i64| UNIX_EPOCH + Duration::new(seconds.max(0) as u64, nanos as u32);
        let times = FileTimes::new().set_accessed(at(about.atime(), about.atime_nsec())).set_modified(at(about.mtime(), about.mtime_nsec()));
        let set = File::options().write(true).open(target).and_then(|file| file.set_times(times));
        set.map_err(|error| node::system_error(&error, "utime", target))?;
        self.copied += 1;
        Ok(())
    }
}
