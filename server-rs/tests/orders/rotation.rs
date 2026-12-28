//! scripts/test-backup-names.js: which backups are kept, and what a restore would change. Their names are in small_files.rs.
use crate::common::*;
use ots_server::backup_names::{parse, to_rotate};
use ots_server::js::{date, json};
use ots_server::state_diff::{diff_states, payload_counts};
use std::collections::HashSet;

const HOUR: i64 = 60 * 60 * 1000;
const DAY: i64 = 24 * HOUR;

/// A fixed "now" in local time, as the names are.
fn now() -> i64 {
    date::local_time(2026, 6, 30, 12, 0, 0)
}

fn named(ago: i64, tag: &str, end: &str) -> String {
    let at = date::local_fields(now() - ago);
    format!("trade-order-data-{:04}{:02}{:02}-{:02}{:02}{:02}{tag}{end}", at.year, at.month, at.day, at.hour, at.minute, at.second)
}

fn own(ago: i64) -> String {
    named(ago, "-abc123", ".sqlite")
}

#[test]
fn two_days_then_one_a_day_then_one_a_week() {
    let last_two_days: Vec<String> = (1..=40).map(|hours| own(hours * HOUR)).collect();
    let daily: Vec<[String; 2]> = (3..30).map(|days| [own(days * DAY), own(days * DAY + 3 * HOUR)]).collect();
    let weekly: Vec<String> = (31..84).map(|days| own(days * DAY)).collect();
    let ancient = [own(90 * DAY), own(200 * DAY)];
    let all: Vec<String> = last_two_days.iter().chain(daily.iter().flatten()).chain(&weekly).chain(&ancient).cloned().collect();
    let removed: HashSet<String> = to_rotate(&all, now(), "abc123").into_iter().collect();
    assert!(last_two_days.iter().all(|name| !removed.contains(name)));
    for [newest, older] in &daily {
        assert!(!removed.contains(newest) && removed.contains(older), "{newest}");
    }
    let kept = weekly.iter().filter(|name| !removed.contains(*name)).count();
    assert!((7..=9).contains(&kept), "{kept} of the weeks");
    assert!(ancient.iter().all(|name| removed.contains(name)));
}

#[test]
fn the_newest_stay_however_old() {
    let few: Vec<String> = (0..30).map(|index| own((200 + index) * DAY)).collect();
    assert!(to_rotate(&few, now(), "abc123").is_empty());
    let snapshots: Vec<String> = (0..25).map(|index| named((100 + index) * DAY, "-abc123", "-before-change.sqlite")).collect();
    let recent = named(80 * DAY, "-abc123", "-before-restore.sqlite");
    let removed = to_rotate(&[snapshots.clone(), vec![recent]].concat(), now(), "abc123");
    assert_eq!(removed, snapshots[19..], "the newest 20, and 90 days");
}

#[test]
fn other_macs_and_other_files_are_left_alone() {
    let theirs = (0..35).map(|index| named((200 + index) * DAY, "-ffffff", ".sqlite"));
    let from_before_the_id = (0..35).map(|index| named((300 + index) * DAY, "", ".sqlite"));
    let others = [named(400 * DAY, "-abc123", ".json"), "holiday-photos.sqlite".into()];
    let removed = to_rotate(&theirs.chain(from_before_the_id).chain(others).collect::<Vec<_>>(), now(), "abc123");
    assert_eq!(removed.len(), 5);
    assert!(removed.iter().all(|name| parse(name).unwrap().tag.is_empty()));
}

fn order(id: &str, more: &str) -> String {
    format!(r#"{{"id":"{id}","num":"PI-{id}","client":"Customer A","amount":100{more}}}"#)
}

fn data(orders: &[String], trash: &[String], customers: &str) -> ots_server::js::Obj {
    object(&format!(r#"{{"orders":[{}],"trashOrders":[{}],"deletedOrders":[],"customers":{customers}}}"#, orders.join(","), trash.join(",")))
}

#[test]
fn what_a_restore_would_change() {
    let mut orders = vec![order("1", ""), order("2", ""), order("3", r#","feishuNotification":{"sentAt":"x"}"#)];
    orders.extend((0..10).map(|index| order(&format!("gone-{index}"), "")));
    let current = data(&orders, &[order("4", "")], r#"{"Customer A":{"country":"US"},"Customer B":{"country":"UK"},"Customer C":{}}"#);
    let next = [order("1", ""), order("2", r#","amount":150"#), order("3", ""), order("4", ""), order("5", "")];
    let next = data(&next, &[], r#"{"Customer A":{"country":"US"},"Customer B":{"country":"FR"},"Customer D":{}}"#);
    assert_eq!(json::stringify_obj(&payload_counts(&current)), r#"{"orders":13,"trashOrders":1,"deletedOrders":0,"customers":3}"#);
    let diff = diff_states(&current, &next);
    // Changed: one that was edited and one that left the trash. That one was sent to Feishu is no change.
    let first_eight = (0..8).map(|index| format!(r#""PI-gone-{index}""#)).collect::<Vec<_>>().join(",");
    assert_eq!(json::stringify_obj(at(&diff, "orders")), format!(r#"{{"added":1,"changed":2,"removed":10,"removedNums":[{first_eight}]}}"#));
    assert_eq!(json::stringify_obj(at(&diff, "customers")), r#"{"added":1,"changed":1,"removed":1,"removedNames":["Customer C"]}"#);
}

#[test]
fn what_newer_versions_add_is_no_change() {
    let changed = |now: &str, then: &str| {
        let diff = diff_states(&data(&[order("1", now)], &[], r#"{"Customer A":{"id":"made-up-id-1"}}"#), &data(&[order("1", then)], &[], r#"{"Customer A":{}}"#));
        (picked(at(&diff, "orders"), "changed"), picked(at(&diff, "customers"), "changed"))
    };
    let (none, one) = (("[0]".into(), "[0]".into()), ("[1]".into(), "[0]".into()));
    assert_eq!(changed(r#","customerId":"made-up-id-1""#, ""), none);
    assert_eq!(changed(r#","payments":[{"id":"pay-before","amount":300,"legacy":true}]"#, ""), none, "made from the total of before");
    assert_eq!(changed(r#","payments":[{"id":"p1","amount":300}]"#, ""), one, "recorded by hand");
}
