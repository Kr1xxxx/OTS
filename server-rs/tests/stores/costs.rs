//! scripts/test-cost-store.js
use crate::common::*;
use ots_server::costs::Costs;
use ots_server::db::Db;
use ots_server::js::{Obj, Value, json};
use ots_server::obj;

const BOOTH: &str = r#"{"kind":"top","name":"human hair wigs","amount":36000,"startsOn":"2024-06-01","endsOn":"2025-05-31","paidOn":"2024-05-26"}"#;

fn database(folder: &Folder) -> Db {
    let db = Db::open(&folder.path("costs.sqlite")).unwrap();
    Costs::prepare(&db).unwrap();
    db
}

fn save(store: &Costs, book: &str, item: &Obj) -> ots_server::error::Result<Obj> {
    store.save(&obj! { "book" => book, "item" => item.clone() }).map(|answer| at(&answer, "item").clone())
}

/// A save by a page that saw this version of the item.
fn edit(store: &Costs, seen: &Obj, changes: &str) -> ots_server::error::Result<Obj> {
    let item = with(seen, changes);
    store.save(&obj! { "book" => string(seen, "book"), "item" => item, "baseUpdatedAt" => string(seen, "updatedAt") }).map(|answer| at(&answer, "item").clone())
}

fn remove(store: &Costs, seen: &Obj) -> ots_server::error::Result<Obj> {
    store.remove(&obj! { "id" => string(seen, "id"), "baseUpdatedAt" => string(seen, "updatedAt") })
}

fn items(store: &Costs) -> Vec<Obj> {
    list(&store.list().unwrap(), "items")
}

/// One line of the month cells of an answer.
fn cells(answer: &Obj, book: &str, kind: &str) -> String {
    json::stringify_obj(at(at(at(answer, "months"), book), kind))
}

#[test]
fn what_an_item_may_be() {
    let folder = Folder::new();
    let db = database(&folder);
    let store = Costs::new(&db);
    let booth = object(BOOTH);
    assert_eq!(json::stringify_obj(&store.list().unwrap()), r#"{"ok":true,"items":[],"months":{"platform":{"ad":{}},"company":{"utility":{},"office":{},"travel":{},"misc":{}}}}"#);

    let saved = save(&store, "platform", &booth).unwrap();
    assert_eq!(string(&saved, "id").len(), 36);
    assert_eq!(picked(&saved, "book kind per name amount startsOn endsOn paidOn note"), r#"["platform","top","total","human hair wigs",36000,"2024-06-01","2025-05-31","2024-05-26",""]"#);
    assert_eq!(saved.get("createdAt"), saved.get("updatedAt"));

    invalid(save(&store, "shop", &booth), "账本无效");
    for (changes, message) in [
        (r#"{"kind":"ads"}"#, "类型无效"),
        (r#"{"kind":"rent"}"#, "类型无效"),
        (r#"{"per":"month"}"#, "记法无效"),
        (r#"{"name":"  "}"#, "名称无效"),
        (r#"{"amount":0}"#, "金额无效"),
        (r#"{"amount":"1e3"}"#, "金额无效"),
        (r#"{"amount":10000000.01}"#, "金额无效"),
        (r#"{"startsOn":"2024-02-30"}"#, "计费开始无效"),
        (r#"{"endsOn":"2024-05-31"}"#, "计费结束不能早于开始"),
        (r#"{"endsOn":"2029-06-01"}"#, "计费周期不能超过 5 年"),
        (r#"{"endsOn":null}"#, "计费结束无效"),
        (r#"{"paidOn":"0202-01-01"}"#, "付款日无效"),
        (r#"{"auctionOn":"2024-11-31"}"#, "竞拍日无效"),
        (r#"{"clicks":1.5}"#, "月均点击无效"),
        (r#"{"clicks":"12 次"}"#, "月均点击无效"),
        (r#"{"clicks":10000001}"#, "月均点击无效"),
    ] {
        invalid(save(&store, "platform", &with(&booth, changes)), message);
    }
    let decimal = save(&store, "platform", &with(&booth, r#"{"amount":"29800.555","name":"出口通\n","kind":"base"}"#)).unwrap();
    assert_eq!(picked(&decimal, "name amount"), r#"["出口通",29800.56]"#, "cents, plain decimal text accepted");

    // Company costs: fixed per month or prepaid; a row stays in its own book.
    let rent = save(&store, "company", &object(r#"{"kind":"rent","per":"month","name":"办公室","amount":5000,"startsOn":"2024-01-01","endsOn":"2024-12-31"}"#)).unwrap();
    assert_eq!(picked(&rent, "book kind per"), r#"["company","rent","month"]"#);
    let fresh = without(&rent, "id");
    invalid(save(&store, "company", &with(&fresh, r#"{"per":"week"}"#)), "记法无效");
    invalid(save(&store, "company", &with(&fresh, r#"{"kind":"base"}"#)), "类型无效");
    invalid(save(&store, "company", &with(&booth, r#"{"kind":"wending","per":"total"}"#)), "类型无效");
    let moved = save(&store, "platform", &with(&rent, r#"{"kind":"base","per":"total"}"#)).unwrap_err();
    assert_eq!(moved.status, Some(409), "an id cannot move to another book");
    // Fixed monthly may leave the end open (stored as ''); a yearly fee or a prepaid one may not.
    let open = save(&store, "company", &object(r#"{"kind":"salary","per":"month","name":"跟单 1 人","amount":6500,"startsOn":"2024-04-01"}"#)).unwrap();
    assert_eq!(string(&open, "endsOn"), "");
    let reopened = edit(&store, &open, r#"{"endsOn":""}"#).unwrap();
    assert_eq!(string(&reopened, "endsOn"), "");
    assert_eq!(string(&edit(&store, &reopened, r#"{"endsOn":"2024-12-31"}"#).unwrap(), "endsOn"), "2024-12-31", "an end can be filled in later");
    invalid(save(&store, "company", &object(r#"{"kind":"rent","per":"total","name":"仓库","amount":1200,"startsOn":"2024-01-01","endsOn":""}"#)), "计费结束无效");
}

#[test]
fn edit_delete_and_undo() {
    let folder = Folder::new();
    let db = database(&folder);
    let store = Costs::new(&db);
    let saved = save(&store, "platform", &object(BOOTH)).unwrap();
    // With the version the page saw; a stale version is a conflict that carries the current row.
    let edited = edit(&store, &saved, r#"{"amount":30000}"#).unwrap();
    assert!(string(&edited, "updatedAt") > string(&saved, "updatedAt"), "every write moves the version on");
    assert_eq!(edited.get("createdAt"), saved.get("createdAt"));
    let conflict = edit(&store, &saved, r#"{"amount":1}"#).unwrap_err();
    assert_eq!((conflict.status, picked(at(&conflict.details.unwrap(), "current"), "amount").as_str()), (Some(409), "[30000]"));

    // Delete needs the current version; undo writes the same row back with its creation time.
    assert_eq!(store.remove(&obj! { "id" => string(&saved, "id") }).unwrap_err().status, Some(428));
    assert_eq!(remove(&store, &saved).unwrap_err().status, Some(409));
    let removed = at(&remove(&store, &edited).unwrap(), "item").clone();
    assert_eq!(picked(&removed, "amount"), "[30000]");
    assert!(items(&store).is_empty());
    assert_eq!(edit(&store, &edited, r#"{"amount":2}"#).unwrap_err().status, Some(404), "editing a row deleted elsewhere");
    let undo = obj! { "book" => "platform", "item" => removed.clone(), "restore" => true };
    let back = store.save(&undo).unwrap();
    assert_eq!(picked(at(&back, "item"), "id amount createdAt"), picked(&edited, "id amount createdAt"));
    assert_eq!(store.save(&undo).unwrap_err().status, Some(409), "undo cannot overwrite a row that is back");

    save(&store, "platform", &with(&object(BOOTH), r#"{"startsOn":"2024-01-01","endsOn":"2024-12-31"}"#)).unwrap();
    assert_eq!(items(&store).iter().map(|item| string(item, "startsOn")).collect::<Vec<_>>(), ["2024-01-01", "2024-06-01"], "sorted by start");

    // A top booth's auction day and clicks: both optional, and only a top booth keeps them.
    let auctioned = save(&store, "platform", &with(&object(BOOTH), r#"{"name":"lash trays","auctionOn":"2024-11-20","clicks":"72"}"#)).unwrap();
    assert_eq!(picked(&auctioned, "auctionOn clicks"), r#"["2024-11-20",72]"#);
    assert_eq!(picked(&edit(&store, &auctioned, r#"{"auctionOn":"","clicks":0}"#).unwrap(), "auctionOn clicks"), r#"["",0]"#);
    for kind in ["base", "wending"] {
        let other = with(&with(&object(BOOTH), r#"{"auctionOn":"2024-11-20","clicks":5}"#), &format!(r#"{{"kind":"{kind}"}}"#));
        assert_eq!(picked(&save(&store, "platform", &other).unwrap(), "kind auctionOn clicks"), format!(r#"["{kind}","",0]"#));
    }
}

#[test]
fn month_cells() {
    let folder = Folder::new();
    let db = database(&folder);
    let store = Costs::new(&db);
    let set = |text: &str| store.set_month(&with(&object(r#"{"book":"platform","kind":"ad"}"#), text));
    // One number per book, kind and month; empty or 0 removes it; months after this one are refused.
    assert_eq!(cells(&set(r#"{"month":"2024-03","amount":"7500"}"#).unwrap(), "platform", "ad"), r#"{"2024-03":7500}"#);
    assert_eq!(cells(&set(r#"{"month":"2024-03","amount":8100.5}"#).unwrap(), "platform", "ad"), r#"{"2024-03":8100.5}"#);
    set(r#"{"month":"2024-01","amount":6200}"#).unwrap();
    let both = set(r#"{"book":"company","kind":"utility","month":"2024-01","amount":830}"#).unwrap();
    assert_eq!(cells(&both, "platform", "ad"), r#"{"2024-01":6200,"2024-03":8100.5}"#);
    assert_eq!(cells(&both, "company", "utility"), r#"{"2024-01":830}"#, "same month in another book and kind is its own cell");
    assert_eq!(cells(&set(r#"{"month":"2024-03","amount":""}"#).unwrap(), "platform", "ad"), r#"{"2024-01":6200}"#);
    assert_eq!(cells(&set(r#"{"month":"2024-01","amount":0}"#).unwrap(), "platform", "ad"), "{}");
    for (cell, message) in [
        (r#"{"kind":"utility","month":"2024-01","amount":1}"#, "类型无效"),
        (r#"{"month":"2024-13","amount":1}"#, "月份无效"),
        (r#"{"month":"2024-02","amount":-5}"#, "金额无效"),
        (r#"{"month":"2099-12","amount":5}"#, "还没到这个月"),
        (r#"{"month":"2024-05","amount":1,"base":-1}"#, "原来的数无效"),
        (r#"{"month":"2024-05","amount":1,"base":"0"}"#, "原来的数无效"),
    ] {
        invalid(set(cell), message);
    }
    // base: what the page saw when it opened the cell. Another window wrote first: the number there now, nothing written.
    set(r#"{"month":"2024-05","amount":900,"base":0}"#).unwrap();
    let raced = set(r#"{"month":"2024-05","amount":950,"base":0}"#).unwrap_err();
    let details = raced.details.unwrap();
    assert_eq!((raced.status, picked(&details, "current").as_str(), cells(&details, "platform", "ad").as_str()), (Some(409), "[900]", r#"{"2024-05":900}"#));
    assert_eq!(cells(&store.list().unwrap(), "platform", "ad"), r#"{"2024-05":900}"#);
    assert_eq!(cells(&set(r#"{"month":"2024-05","amount":"","base":900}"#).unwrap(), "platform", "ad"), "{}");
    let gone = set(r#"{"month":"2024-05","amount":1,"base":900}"#).unwrap_err();
    assert_eq!((gone.status, picked(&gone.details.unwrap(), "current").as_str()), (Some(409), "[0]"));
}

#[test]
fn several_at_once() {
    let folder = Folder::new();
    let db = database(&folder);
    let store = Costs::new(&db);
    let booth = object(BOOTH);
    let saved = save(&store, "platform", &booth).unwrap();
    let many = |items: Value| store.save_many(&obj! { "book" => "platform", "items" => items });
    // All of them new (an id that came along is not used), in one transaction.
    let second = with(&object(r#"{"kind":"base","name":"金品诚企","amount":90000,"startsOn":"2025-02-01","endsOn":"2026-01-31"}"#), &format!(r#"{{"id":"{}"}}"#, string(&saved, "id")));
    let first = value(r#"{"kind":"top","name":"lash tweezers","amount":"3630","startsOn":"2025-03-01","endsOn":"2026-02-28","paidOn":"2025-02-11","clicks":24}"#);
    let batch = list(&many(Value::Arr(vec![first, second.into()])).unwrap(), "items");
    assert_ne!(string(&batch[1], "id"), string(&saved, "id"));
    assert_eq!(batch.iter().map(|item| picked(item, "kind amount clicks")).collect::<Vec<_>>(), [r#"["top",3630,24]"#, r#"["base",90000,0]"#]);
    assert_eq!(items(&store).len(), 3);
    // One bad row: nothing is written, and the message says which one.
    let details = refused(many(Value::Arr(vec![booth.clone().into(), with(&booth, r#"{"amount":0}"#).into()])), 400, "第 2 笔：金额无效");
    assert_eq!(picked(&details, "index"), "[1]");
    invalid(many(Value::Arr(vec![booth.clone().into(), Value::Null])), "第 2 笔：费用内容无效");
    invalid(many(Value::Arr(Vec::new())), "没有要记的");
    invalid(many(value("{}")), "没有要记的");
    invalid(many(Value::Arr(vec![booth.clone().into(); 501])), "一次最多记 500 笔");
    invalid(store.save_many(&obj! { "book" => "shop", "items" => Value::Arr(vec![booth.into()]) }), "账本无效");
    assert_eq!(items(&store).len(), 3, "a failed batch writes nothing");
}

#[test]
fn rows_that_never_went_through_a_save() {
    let folder = Folder::new();
    let db = database(&folder);
    // A restored backup brings its own rows: bad ones are left out when read.
    db.exec("INSERT INTO cost_items(id, book, kind, per, name, amount, starts_on, ends_on, created_at, updated_at) VALUES
        ('bad-kind-01', 'platform', 'x', 'total', 'a', 1, '2024-01-01', '2024-12-31', 'x', 'x'), ('bad-date-01', 'platform', 'top', 'total', 'a', 1, '2024-01-01', 'soon', 'x', 'x'),
        ('backwards1', 'platform', 'top', 'total', 'a', 1, '2024-05-01', '2024-01-01', 'x', 'x'), ('bad-book-01', 'shop', 'top', 'total', 'a', 1, '2024-01-01', '2024-02-01', 'x', 'x'),
        ('bad-per-001', 'platform', 'top', 'month', 'a', 1, '2024-01-01', '2024-02-01', 'x', 'x'), ('open-total1', 'company', 'rent', 'total', 'a', 1, '2024-01-01', '', 'x', 'x'),
        ('open-month1', 'company', 'rent', 'month', 'a', 1, '2024-01-01', '', 'x', 'x');
        INSERT INTO cost_months(book, kind, month, amount, updated_at) VALUES('platform', 'ad', 'garbage', 5, 'x'), ('shop', 'ad', '2024-01', 5, 'x')").unwrap();
    Costs::prepare(&db).unwrap();
    let store = Costs::new(&db);
    assert_eq!(items(&store).iter().map(|item| string(item, "id")).collect::<Vec<_>>(), ["open-month1"], "an open end is fine only for fixed monthly");
    assert_eq!(cells(&store.list().unwrap(), "platform", "ad"), "{}");
}

#[test]
fn tables_of_older_versions() {
    // The first version (阿里费用) kept its own two tables: opening such a database moves them over and drops them.
    let folder = Folder::new();
    let old = Db::open(&folder.path("first.sqlite")).unwrap();
    old.exec("CREATE TABLE alibaba_costs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, amount REAL NOT NULL CHECK(amount > 0), starts_on TEXT NOT NULL,
          ends_on TEXT NOT NULL, paid_on TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE alibaba_ad_months (month TEXT PRIMARY KEY, amount REAL NOT NULL CHECK(amount > 0), updated_at TEXT NOT NULL);
        INSERT INTO alibaba_costs VALUES('legacy-0001', 'base', '出口通', 29800, '2024-03-15', '2025-03-14', '2024-03-10', '', '2024-03-10T00:00:00.000Z', '2024-03-10T00:00:00.000Z');
        INSERT INTO alibaba_ad_months VALUES('2024-04', 5100, '2024-05-01T00:00:00.000Z');").unwrap();
    Costs::prepare(&old).unwrap();
    let store = Costs::new(&old);
    let moved: Vec<_> = items(&store).iter().map(|item| picked(item, "id book kind per amount paidOn updatedAt")).collect();
    assert_eq!(moved, [r#"["legacy-0001","platform","base","total",29800,"2024-03-10","2024-03-10T00:00:00.000Z"]"#]);
    assert_eq!(cells(&store.list().unwrap(), "platform", "ad"), r#"{"2024-04":5100}"#);
    assert_eq!(old.count("SELECT COUNT(*) AS count FROM sqlite_master WHERE name LIKE 'alibaba_%'").unwrap(), 0.0, "old tables are gone");

    // From before 2026-12-11: no auction or clicks columns, 问鼎 kept under 基础会员. Opening it adds the columns and moves 问鼎 only.
    let before = Db::open(&folder.path("before.sqlite")).unwrap();
    before.exec("CREATE TABLE cost_items (id TEXT PRIMARY KEY, book TEXT NOT NULL, kind TEXT NOT NULL, per TEXT NOT NULL DEFAULT 'total', name TEXT NOT NULL,
          amount REAL NOT NULL CHECK(amount > 0), starts_on TEXT NOT NULL, ends_on TEXT NOT NULL, paid_on TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO cost_items VALUES('wending-01', 'platform', 'base', 'total', '问鼎 2023', 120000, '2023-07-01', '2024-06-30', '', '', 'x', '2023-07-01T00:00:00.000Z');
        INSERT INTO cost_items VALUES('base-00001', 'platform', 'base', 'total', '出口通', 29800, '2023-07-01', '2024-06-30', '', '', 'x', '2023-07-01T00:00:00.000Z');
        INSERT INTO cost_items VALUES('company-01', 'company', 'other', 'month', '问鼎咨询', 100, '2023-07-01', '', '', '', 'x', '2023-07-01T00:00:00.000Z');
        INSERT INTO cost_items VALUES('top-000001', 'platform', 'top', 'total', 'lash trays', 4800, '2023-07-01', '2024-06-30', '', '', 'x', '2023-07-01T00:00:00.000Z');").unwrap();
    // Opening it again changes nothing.
    for _ in 0..2 {
        Costs::prepare(&before).unwrap();
        let mut rows: Vec<_> = items(&Costs::new(&before)).iter().map(|item| picked(item, "id kind auctionOn clicks updatedAt")).collect();
        rows.sort();
        let row = |id: &str, kind: &str| format!(r#"["{id}","{kind}","",0,"2023-07-01T00:00:00.000Z"]"#);
        assert_eq!(rows, [row("base-00001", "base"), row("company-01", "other"), row("top-000001", "top"), row("wending-01", "wending")]);
    }
    let store = Costs::new(&before);
    let top = items(&store).into_iter().find(|item| string(item, "id") == "top-000001").unwrap();
    assert_eq!(picked(&edit(&store, &top, r#"{"auctionOn":"2024-05-01","clicks":47}"#).unwrap(), "auctionOn clicks"), r#"["2024-05-01",47]"#, "the added columns take writes");
}
