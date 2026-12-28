//! scripts/test-store-fields.js
use crate::common::{Folder, invalid};
use ots_server::db::Db;
use ots_server::error::Error;
use ots_server::js::{JsStr, Value};
use ots_server::store_fields::*;

fn text(text: &str) -> Value {
    text.into()
}

#[test]
fn text_amounts_and_dates() {
    assert_eq!(bounded(Some(&text("  一行\n两行 ")), "名称", 20).unwrap(), *"一行 两行");
    assert_eq!(optional(None, "备注", 20).unwrap(), *"");
    invalid(bounded(Some(&text("\u{7}")), "名称", 20), "名称无效");
    invalid(bounded(Some(&text("12345")), "名称", 4), "名称无效");
    assert_eq!([decimal(Some(&text(" 12.5 "))), decimal(Some(&3.into()))], [12.5, 3.0]);
    for value in [text("1e3"), text("0x10"), Value::Null] {
        assert!(decimal(Some(&value)).is_nan(), "{value:?}");
    }
    assert_eq!(["2024-02-29", "2025-02-29", "1999-12-31", "2101-01-01", ""].map(valid_date), [true, false, false, false, false]);
    assert_eq!(iso_date_until(Some(&text("2026-03-01")), "日期", "2026-03-01").unwrap(), "2026-03-01");
    invalid(iso_date_until(Some(&text("2026-03-02")), "日期", "2026-03-01"), "日期无效");
    invalid(iso_date(None, "日期"), "日期无效");
}

#[test]
fn a_write_that_fails_is_undone_as_a_whole_and_reports_its_first_error() {
    let folder = Folder::new();
    let db = Db::open(&folder.path("fields.sqlite")).unwrap();
    db.exec("CREATE TABLE t(n INTEGER UNIQUE)").unwrap();
    let rows = || db.all("SELECT n FROM t ORDER BY n", &[]).unwrap().iter().map(|row| row.get("n").unwrap().to_number()).collect::<Vec<_>>();
    assert_eq!(transaction(&db, || db.exec("INSERT INTO t VALUES(1)").map(|()| "done")).unwrap(), "done");
    let stopped = transaction(&db, || {
        db.exec("INSERT INTO t VALUES(2)")?;
        Err::<(), _>(Error::new("stop"))
    });
    assert_eq!(stopped.unwrap_err().message, JsStr::from("stop"));
    assert_eq!(rows(), [1.0], "a failed write leaves nothing behind");
    // SQLite ends the transaction itself on a full disk; OR ROLLBACK does the same here. The page must be told the first
    // error, not "cannot rollback - no transaction is active", and the next write must still work.
    let error = transaction(&db, || db.exec("INSERT OR ROLLBACK INTO t VALUES(1)")).unwrap_err();
    assert!(error.message.to_string().contains("UNIQUE constraint failed"), "{}", error.message);
    transaction(&db, || db.exec("INSERT INTO t VALUES(3)")).unwrap();
    assert_eq!(rows(), [1.0, 3.0]);
}
