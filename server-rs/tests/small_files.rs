//! The page's preferences (scripts/test-ui-prefs.js), how small files are written, the names of backups
//! (scripts/test-backup-names.js).
use ots_server::js::{Obj, Value, date, json};
use ots_server::{backup_names, file_store, ui_prefs};
use std::os::unix::fs::PermissionsExt;

mod common;
use common::Folder;

fn value(text: &str) -> Value {
    json::parse(&text.into()).unwrap()
}

fn stored(prefs: &Obj) -> String {
    json::stringify_obj(prefs)
}

#[test]
fn preferences_are_kept_and_refused() {
    let folder = Folder::new();
    let file = folder.path("ui-prefs.json");
    assert_eq!(stored(&ui_prefs::read(&file)), "{}");
    ui_prefs::write(&file, Some(&value(r#"{"ots-accent-v1":"teal","trade-order-system-theme":"dark"}"#))).unwrap();
    // A removed value is remembered as removed.
    ui_prefs::write(&file, Some(&value(r#"{"trade-order-system-theme":null}"#))).unwrap();
    let kept = r#"{"ots-accent-v1":"teal","trade-order-system-theme":null}"#;
    assert_eq!(std::fs::read_to_string(&file).unwrap(), kept);
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(folder.names(), ["ui-prefs.json"], "no temporary file stays behind");

    let long = format!(r#"{{"ots-accent-v1":"{}"}}"#, "x".repeat(256 * 1024 + 1));
    let many = format!("{{{}}}", (0..40).map(|n| format!(r#""key-{n}":"x""#)).collect::<Vec<_>>().join(","));
    for bad in ["null", "[]", r#"{"Bad Key":"x"}"#, r#"{"../x":"x"}"#, r#"{"ots-accent-v1":5}"#, r#"{"ots-accent-v1":{"a":1}}"#, &long, &many] {
        let error = ui_prefs::write(&file, Some(&value(bad))).unwrap_err();
        assert_eq!(error.status, Some(400), "{}", &bad[..bad.len().min(40)]);
    }
    assert!(ui_prefs::write(&file, None).is_err());
    assert_eq!(stored(&ui_prefs::read(&file)), kept, "a refused write changes nothing");

    // Edited by hand or damaged: what is not a valid entry is dropped.
    for (content, left) in [(r#"{"ots-accent-v1":"rose","Bad Key":"x","ots-greet-v1":{"a":1},"ots-modal-style-v1":null}"#, r#"{"ots-accent-v1":"rose","ots-modal-style-v1":null}"#), ("{ not json", "{}"), ("[1,2]", "{}")] {
        std::fs::write(&file, content).unwrap();
        assert_eq!(stored(&ui_prefs::read(&file)), left);
    }
}

#[test]
fn preferences_cannot_leave_their_tag_in_the_page() {
    let prefs = value(r#"{"ots-notif-events-v1":"5 < 6 & \"quoted\" </script><meta x=\">"}"#);
    let page = ui_prefs::page_with_prefs("<head><meta name=\"ots-prefs\" content=\"\"></head>$& $1", prefs.as_obj().unwrap());
    assert_eq!(page, "<head><meta name=\"ots-prefs\" content=\"{&quot;ots-notif-events-v1&quot;:&quot;5 &lt; 6 &amp; \\&quot;quoted\\&quot; &lt;/script&gt;&lt;meta x=\\&quot;&gt;&quot;}\"></head>$& $1");
    assert_eq!(ui_prefs::page_with_prefs("<p>no tag</p>", prefs.as_obj().unwrap()), "<p>no tag</p>");
}

#[test]
fn a_write_that_fails_leaves_the_old_file() {
    let folder = Folder::new();
    std::fs::create_dir(folder.path("taken")).unwrap();
    assert!(file_store::atomic_write(&folder.path("taken"), b"x").is_err());
    assert!(file_store::atomic_write(&folder.path("none/file"), b"x").is_err());
    assert_eq!(folder.names(), ["taken"]);
}

#[test]
fn only_names_ots_gives_are_backups() {
    let backup = backup_names::parse("trade-order-data-20260630-113000-abc123-before-import-2.sqlite").unwrap();
    assert_eq!((backup.tag.as_str(), backup.reason.as_str()), ("abc123", "import"));
    assert_eq!(date::local_fields(backup.at).hour, 11);
    assert_eq!(backup_names::parse("trade-order-data-20260630-113000.sqlite").unwrap().tag, "");
    for name in ["trade-order-data.sqlite", "holiday.sqlite", "trade-order-data-20260630-113000.sqlite.partial", "trade-order-data-20260630-113000-before-lunch.sqlite", "x-trade-order-data-20260630-113000.sqlite", "trade-order-data-20260630-113000.sqlite\n"] {
        assert!(!backup_names::is_backup(name), "{name:?}");
    }
}
