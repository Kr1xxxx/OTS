//! How backup files are named (backup-names.js). The folder may be one the person chose, with other files in it: only names
//! OTS gives count.
//!
//! `trade-order-data-<day>-<time>[-<first 6 of the database id>][-before-<reason>][-<number>].sqlite`
use crate::js::{date, number};
use crate::regex;
use std::collections::HashSet;

/// Why a backup was made before something else happened: customers merged or deleted, an import, the demo data, a restore, an
/// app update, the first start of a version that adds fields.
pub const REASONS: [&str; 7] = ["change", "import", "reset", "restore", "update", "migrate", "rust"];

#[derive(Clone, Debug)]
pub struct BackupName {
    pub name: String,
    /// By the name, in local time; copying a file changes its own times.
    pub at: i64,
    pub tag: String,
    pub reason: String,
}

pub fn parse(name: &str) -> Option<BackupName> {
    let pattern = regex!(r"^trade-order-data-(\d{8})-(\d{6})(?:-([0-9a-f]{6}))?(?:-before-(change|import|reset|restore|update|migrate|rust))?(?:-\d+)?\.(?:sqlite|json)$");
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

/// Now, as names of files have it: `20261228-093000`.
pub fn timestamp() -> String {
    let at = date::local_fields(date::now_ms());
    format!("{:04}{:02}{:02}-{:02}{:02}{:02}", at.year, at.month, at.day, at.hour, at.minute, at.second)
}

/// The database backups that are this database's, or from before names said whose they are. The newest first.
pub fn own<'a>(names: impl IntoIterator<Item = &'a String>, tag: &str) -> Vec<BackupName> {
    let mut own = databases(names);
    own.retain(|backup| is_own(backup, tag));
    own
}

pub fn is_own(backup: &BackupName, tag: &str) -> bool {
    backup.tag.is_empty() || tag.is_empty() || backup.tag == tag
}

/// All database backups, the newest first.
pub fn databases<'a>(names: impl IntoIterator<Item = &'a String>) -> Vec<BackupName> {
    let mut backups: Vec<BackupName> = names.into_iter().filter(|name| name.ends_with(".sqlite")).filter_map(|name| parse(name)).collect();
    backups.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| b.name.cmp(&a.name)));
    backups
}

/// The backups to delete. Of the usual ones the newest 30 stay, all of the last 48 hours, one a day for 30 days and one a week
/// for twelve weeks; of those made before something else happened, all of 90 days and at least the newest 20. Another Mac's
/// backups in the same folder are left alone.
pub fn to_rotate(names: &[String], now: i64, tag: &str) -> Vec<String> {
    const DAY: i64 = date::DAY_MS;
    let own = own(names, tag);
    let (regular, snapshots): (Vec<&BackupName>, Vec<&BackupName>) = own.iter().partition(|backup| backup.reason.is_empty());
    let first_week = date::local_time(2001, 1, 1, 0, 0, 0);
    let (mut days, mut weeks) = (HashSet::new(), HashSet::new());
    let mut keep = HashSet::new();
    for (index, backup) in regular.iter().enumerate() {
        let age = now - backup.at;
        let on = date::local_fields(backup.at);
        let stays = age < 2 * DAY
            || (age < 30 * DAY && days.insert((on.year, on.month, on.day)))
            || ((30 * DAY..84 * DAY).contains(&age) && weeks.insert((backup.at - first_week).div_euclid(7 * DAY)));
        if stays || index < 30 {
            keep.insert(&backup.name);
        }
    }
    for (index, backup) in snapshots.iter().enumerate() {
        if index < 20 || now - backup.at < 90 * DAY {
            keep.insert(&backup.name);
        }
    }
    own.iter().filter(|backup| !keep.contains(&backup.name)).map(|backup| backup.name.clone()).collect()
}
