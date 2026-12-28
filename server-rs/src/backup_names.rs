//! How backup files are named (backup-names.js). The folder may be one the person chose, with other files in it: only names
//! OTS gives count.
//!
//! `trade-order-data-<day>-<time>[-<first 6 of the database id>][-before-<reason>][-<number>].sqlite`
use crate::js::{date, number};
use crate::regex;

pub struct BackupName {
    pub name: String,
    /// By the name, in local time; copying a file changes its own times.
    pub at: i64,
    pub tag: String,
    pub reason: String,
}

pub fn parse(name: &str) -> Option<BackupName> {
    let pattern = regex!(r"^trade-order-data-(\d{8})-(\d{6})(?:-([0-9a-f]{6}))?(?:-before-(change|import|reset|restore|update|migrate))?(?:-\d+)?\.(?:sqlite|json)$");
    let found = pattern.find(name)?;
    let part = |index: usize| found.group(index).map(|range| &name[range]).unwrap_or("");
    let digits = |text: &str| number::string_to_number(text) as i64;
    let (day, time) = (part(1), part(2));
    let at = date::local_time(digits(&day[..4]), digits(&day[4..6]), digits(&day[6..]), digits(&time[..2]), digits(&time[2..4]), digits(&time[4..]));
    Some(BackupName { name: name.into(), at, tag: part(3).into(), reason: part(4).into() })
}

pub fn is_backup(name: &str) -> bool {
    parse(name).is_some()
}
