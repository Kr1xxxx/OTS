//! scripts/test-subscription-store.js
use crate::common::*;
use ots_server::db::Db;
use ots_server::error::Result;
use ots_server::js::{Obj, Value, json};
use ots_server::obj;
use ots_server::subscriptions::Subscriptions;

const SAMPLE: &str = r##"{"name":"ChatGPT Plus","note":"个人账号","amount":19.994,"currency":"USD","cycleMonths":1,"startDate":"2024-11-24","category":"AI","color":"#5B3CC4","status":"active"}"##;

fn sample(changes: &str) -> Obj {
    with(&object(SAMPLE), changes)
}

fn database(folder: &Folder) -> Db {
    let db = Db::open(&folder.path("renewals.sqlite")).unwrap();
    Subscriptions::prepare(&db).unwrap();
    db
}

struct Store<'a>(Subscriptions<'a>);

impl Store<'_> {
    fn write(&self, item: &Obj, base: Option<&str>, restore: bool) -> Result<Obj> {
        self.0.save(Some(&item.clone().into()), base.map(Into::into).as_ref(), restore).map(|answer| at(&answer, "item").clone())
    }

    fn save(&self, item: &Obj) -> Result<Obj> {
        self.write(item, None, false)
    }

    /// The saved item with these changes, from a page that saw this version of it.
    fn edit(&self, seen: &Obj, changes: &str) -> Result<Obj> {
        self.write(&with(seen, changes), Some(&string(seen, "updatedAt")), false)
    }

    fn remove(&self, seen: &Obj) -> Result<Obj> {
        self.0.remove(&obj! { "id" => string(seen, "id"), "baseUpdatedAt" => string(seen, "updatedAt") }).map(|answer| at(&answer, "item").clone())
    }

    fn list(&self) -> Obj {
        self.0.list().unwrap()
    }

    fn items(&self) -> Vec<Obj> {
        list(&self.list(), "items")
    }

    fn find(&self, id: &str) -> Obj {
        self.items().into_iter().find(|item| string(item, "id") == id).unwrap()
    }

    fn wallets(&self) -> String {
        picked(&self.list(), "wallets")
    }

    fn options(&self, text: &str) -> Result<Obj> {
        self.0.set_options(&object(text))
    }
}

#[test]
fn saved_fields() {
    let folder = Folder::new();
    let db = database(&folder);
    let store = Store(Subscriptions::new(&db));
    assert_eq!(picked(&store.list(), "items usdCnyRate wallets customCycles customPaymentMethods"), "[[],7.1,{},[],[]]");
    let item = store.save(&sample("{}")).unwrap();
    assert_eq!(string(&item, "id").len(), 36);
    // Amounts have two decimals, an active one has no end, the old cycleMonths is a cycle of months.
    assert_eq!(picked(&item, "amount color endsOn extra cycleUnit cycleCount paymentMethod priceChanges stopOn"), r##"[19.99,"#5b3cc4","",{},"month",1,"",[],""]"##);
    let fortnightly = store.save(&sample(r#"{"cycleUnit":"day","cycleCount":14,"paymentMethod":" 招行信用卡 "}"#)).unwrap();
    assert_eq!(picked(&fortnightly, "cycleUnit cycleCount paymentMethod"), r#"["day",14,"招行信用卡"]"#);
    assert_eq!(picked(&store.save(&with(&fortnightly, r#"{"cycleUnit":"month","cycleCount":3}"#)).unwrap(), "cycleCount"), "[3]", "any month count is allowed");

    let renamed = store.save(&with(&item, r#"{"name":"ChatGPT Team","endsOn":"2026-01-01"}"#)).unwrap();
    assert_eq!(renamed.get("createdAt"), item.get("createdAt"), "editing keeps the creation time");
    assert_eq!(string(&renamed, "endsOn"), "", "an active one ignores a stray end date");
    assert_eq!(string(&store.save(&with(&renamed, r#"{"status":"cancelled","endsOn":"2026-11-24"}"#)).unwrap(), "endsOn"), "2026-11-24");
    invalid(store.save(&with(&renamed, r#"{"status":"cancelled","endsOn":""}"#)), "到期日无效");

    // Control characters become spaces. Types are free labels; the old name maps to the new one.
    assert_eq!(string(&store.save(&sample(r#"{"name":"Bell\u0007 name\nline"}"#)).unwrap(), "name"), "Bell  name line");
    let domain = store.save(&sample(r#"{"name":"example.com","category":"域名","provider":" Cloudflare ","autoRenew":false}"#)).unwrap();
    assert_eq!(picked(&domain, "category provider autoRenew"), r#"["域名","Cloudflare",false]"#);
    let old_name = store.save(&without(&with(&domain, r#"{"category":"工具效率"}"#), "autoRenew")).unwrap();
    assert_eq!(picked(&old_name, "category autoRenew"), r#"["软件",true]"#, "auto-renew defaults to on");
    assert_eq!(string(&store.save(&with(&domain, r#"{"category":"邮箱"}"#)).unwrap(), "category"), "邮箱");

    // Manual renewals record what the user has renewed: new ones start at today, edits keep it, automatic ones do not have it.
    let manual = store.save(&sample(r#"{"name":"example.org","autoRenew":false}"#)).unwrap();
    assert_eq!(string(&manual, "renewedThrough"), ots_server::store_fields::today());
    assert_eq!(store.save(&without(&manual, "renewedThrough")).unwrap().get("renewedThrough"), manual.get("renewedThrough"));
    assert_eq!(string(&store.save(&with(&manual, r#"{"renewedThrough":"2027-01-01"}"#)).unwrap(), "renewedThrough"), "2027-01-01");
    invalid(store.save(&with(&manual, r#"{"renewedThrough":"2027-02-30"}"#)), "已续费日期无效");
    assert_eq!(string(&store.save(&sample("{}")).unwrap(), "renewedThrough"), "");
}

#[test]
fn what_is_refused() {
    let folder = Folder::new();
    let db = database(&folder);
    let store = Store(Subscriptions::new(&db));
    let long = |field: &str, length: usize| format!(r#"{{"{field}":"{}"}}"#, "x".repeat(length));
    for (changes, message) in [
        (r#"{"name":"  "}"#, "名称无效"),
        (&long("name", 81), "名称无效"),
        (r#"{"amount":0}"#, "金额无效"),
        (r#"{"amount":"abc"}"#, "金额无效"),
        (r#"{"amount":"0x10"}"#, "金额无效"),
        (r#"{"amount":"1e3"}"#, "金额无效"),
        (r#"{"currency":"EUR"}"#, "币种无效"),
        (r#"{"cycleMonths":0}"#, "扣费周期无效"),
        (r#"{"cycleUnit":"week","cycleCount":1}"#, "扣费周期无效"),
        (r#"{"cycleUnit":"month","cycleCount":121}"#, "扣费周期无效"),
        (r#"{"cycleUnit":"day","cycleCount":1.5}"#, "扣费周期无效"),
        (&long("paymentMethod", 41), "付款方式无效"),
        (r#"{"startDate":"2026-02-30"}"#, "开始日期无效"),
        (r#"{"startDate":"0202-01-01"}"#, "开始日期无效"),
        (r#"{"startDate":"2200-01-01"}"#, "开始日期无效"),
        (r#"{"status":"cancelled","endsOn":"2024-01-01"}"#, "到期日不能早于开始日期"),
        (r#"{"stopOn":"2024-01-01"}"#, "预计停止时间不能早于开始日期"),
        (r#"{"stopOn":"2026-13-01"}"#, "预计停止时间无效"),
        (r#"{"autoRenew":"false"}"#, "续费方式无效"),
        (r#"{"category":""}"#, "类型无效"),
        (&long("category", 21), "类型无效"),
        (&long("provider", 41), "服务商无效"),
        (r#"{"color":"red"}"#, "颜色无效"),
        (r#"{"status":"paused"}"#, "状态无效"),
        (r#"{"id":"../x"}"#, "续费项标识无效"),
        (r#"{"priceChanges":[{"from":"x","amount":1}]}"#, "周期价格日期无效"),
        (r#"{"priceChanges":[{"from":"2026-01-01","amount":-1}]}"#, "周期价格无效"),
        (r#"{"priceChanges":"nope"}"#, "周期价格无效"),
        (r#"{"terms":"x"}"#, "历史设置无效"),
        (r#"{"iconImage":"data:image/svg+xml;base64,PHN2Zz4="}"#, "图标图片无效"),
        (r#"{"iconImage":"javascript:alert(1)"}"#, "图标图片无效"),
        (&format!(r#"{{"iconImage":"data:image/png;base64,{}"}}"#, "A".repeat(60000)), "图标图片太大"),
    ] {
        invalid(store.save(&sample(changes)), message);
    }
    invalid(store.0.save(Some(&Value::Null), None, false), "续费内容无效");
    invalid(store.0.save(None, None, false), "续费内容无效");
    assert!(store.items().is_empty());
}

#[test]
fn prices_and_earlier_settings() {
    let folder = Folder::new();
    let db = database(&folder);
    let store = Store(Subscriptions::new(&db));
    let item = store.save(&sample("{}")).unwrap();
    // Same period and kind: the later entry stays. A one-off price off the charge days (the 24th) never applies and is
    // dropped; an onward one before the start moves to it.
    let priced = store.save(&with(&item, r#"{"stopOn":"2026-12-31","priceChanges":[{"from":"2026-09-01","amount":25.555},{"from":"2026-03-24","amount":18,"once":true},
        {"from":"2026-09-01","amount":26},{"from":"2026-03-01","amount":99,"once":true},{"from":"2024-01-01","amount":"19.99"}]}"#)).unwrap();
    assert_eq!(
        picked(&priced, "priceChanges stopOn"),
        r#"[[{"from":"2024-11-24","amount":19.99,"once":false},{"from":"2026-03-24","amount":18,"once":true},{"from":"2026-09-01","amount":26,"once":false}],"2026-12-31"]"#
    );
    assert_eq!(string(&store.save(&with(&priced, r#"{"stopOn":""}"#)).unwrap(), "stopOn"), "", "clearing the planned stop");

    // Earlier settings must end on or before the current start and follow each other.
    let term = object(r#"{"startDate":"2023-11-24","until":"2024-11-24","amount":15,"currency":"USD","cycleUnit":"month","cycleCount":12,"paymentMethod":"PayPal","category":"AI","priceChanges":[]}"#);
    let terms = |list: &[&Obj]| with(&item, &format!(r#"{{"terms":[{}]}}"#, list.iter().map(|term| json::stringify_obj(term)).collect::<Vec<_>>().join(",")));
    let kept = store.save(&terms(&[&term])).unwrap();
    assert_eq!(list(&kept, "terms"), std::slice::from_ref(&term));
    assert_eq!(list(&store.find(&string(&item, "id")), "terms").len(), 1);
    invalid(store.save(&terms(&[&with(&term, r#"{"until":"2025-01-01"}"#)])), "历史设置无效");
    invalid(store.save(&terms(&[&with(&term, r#"{"until":"2023-11-24"}"#)])), "历史设置无效");
    invalid(store.save(&terms(&[&term, &term])), "历史设置无效");
    assert!(list(&store.save(&terms(&[])).unwrap(), "terms").is_empty());

    // Charged on the 31st, or the last day there is.
    let changes = r#"[{"from":"2026-02-28","amount":4,"once":true},{"from":"2026-03-31","amount":7,"once":true}]"#;
    let anchored = store.save(&sample(&format!(r#"{{"startDate":"2026-02-28","cycleAnchorDay":31,"priceChanges":{changes}}}"#))).unwrap();
    assert_eq!(picked(&anchored, "cycleAnchorDay priceChanges"), format!("[31,{changes}]"));
    let term = with(&term, &format!(r#"{{"cycleCount":1,"startDate":"2026-02-28","until":"2026-04-30","cycleAnchorDay":31,"priceChanges":{changes}}}"#));
    let later = store.save(&with(&anchored, &format!(r#"{{"startDate":"2026-04-30","priceChanges":[],"terms":[{}]}}"#, json::stringify_obj(&term)))).unwrap();
    // JavaScript's deepEqual does not ask for an order of the keys.
    let kept = &list(&later, "terms")[0];
    assert_eq!(kept.len(), term.len());
    assert!(term.iter().all(|(key, value)| kept.get_js(&key) == Some(value)), "{}", json::stringify_obj(kept));

    let png = "data:image/png;base64,iVBORw0KGgo=";
    let pictured = store.save(&sample(&format!(r#"{{"name":"飞书","iconImage":"{png}","extra":{{"icon":"image"}}}}"#))).unwrap();
    assert_eq!(picked(&pictured, "iconImage extra"), format!(r#"["{png}",{{"icon":"image"}}]"#));
    assert!(!store.save(&with(&pictured, r#"{"iconImage":""}"#)).unwrap().has("iconImage"), "saving without a picture drops it");
    db.run("UPDATE subscriptions SET icon_image = 'data:text/html;base64,PGI+' WHERE id = ?", &[(&string(&pictured, "id")).into()]).unwrap();
    assert!(!store.find(&string(&pictured, "id")).has("iconImage"), "a stored value that is not an image is not handed to the page");
}

#[test]
fn edits_deletes_and_undo_from_two_windows() {
    let folder = Folder::new();
    let db = database(&folder);
    let store = Store(Subscriptions::new(&db));
    let conflict = |result: Result<Obj>| {
        let error = result.unwrap_err();
        assert_eq!(error.status, Some(409), "{}", error.message);
        picked(at(&error.details.unwrap(), "current"), "amount note")
    };
    let first = store.save(&sample(r#"{"amount":12,"note":"A"}"#)).unwrap();
    // Within one millisecond too, every write moves the version on.
    let second = store.edit(&first, r#"{"amount":34}"#).unwrap();
    assert!(string(&second, "updatedAt") > string(&first, "updatedAt"));
    assert_eq!(conflict(store.edit(&first, r#"{"note":"B"}"#)), r#"[34,"A"]"#);
    assert_eq!(conflict(store.write(&second, Some("2000-01-01T00:00:00.000Z"), false)), r#"[34,"A"]"#);
    assert_eq!(conflict(store.remove(&first)), r#"[34,"A"]"#);
    let id = string(&first, "id");
    assert_eq!(store.0.remove(&obj! { "id" => &id }).unwrap_err().status, Some(428));

    let deleted = store.remove(&second).unwrap();
    assert_eq!(deleted, second);
    assert_eq!(store.0.remove(&obj! { "id" => &id }).unwrap_err().status, Some(404), "deleting twice");
    assert_eq!(store.edit(&second, "{}").unwrap_err().status, Some(404), "editing a deleted record says so");
    // The same id is used again and deleted again: the first deletion can no longer be undone, the second can.
    let replacement = store.save(&with(&first, r#"{"amount":34}"#)).unwrap();
    assert!(string(&replacement, "updatedAt") > string(&second, "updatedAt"));
    assert_eq!(conflict(store.write(&deleted, None, true)), r#"[34,"A"]"#);
    store.remove(&replacement).unwrap();
    assert_eq!(store.write(&deleted, None, true).unwrap_err().status, Some(409));
    let back = store.write(&replacement, Some(&string(&replacement, "updatedAt")), true).unwrap();
    assert_eq!(picked(&back, "id amount createdAt"), picked(&replacement, "id amount createdAt"));
}

#[test]
fn the_rate_and_own_options() {
    let folder = Folder::new();
    let db = database(&folder);
    let store = Store(Subscriptions::new(&db));
    let rate = |text: &str| store.0.set_rate(&object(text));
    assert_eq!(picked(&rate(r#"{"usdCnyRate":"6.8966"}"#).unwrap(), "usdCnyRate"), "[6.8966]");
    for bad in ["0.00001", "0", "101", "\"x\""] {
        invalid(rate(&format!(r#"{{"usdCnyRate":{bad}}}"#)), "汇率无效");
    }
    assert_eq!(picked(&store.list(), "usdCnyRate"), "[6.8966]");

    let options = store.options(r#"{"baseOptions":{"customCycles":[],"customPaymentMethods":[]},"customCycles":[{"unit":"day","count":14},{"unit":"day","count":14},{"unit":"month","count":2}],
        "customPaymentMethods":["招行信用卡","招行信用卡","支付宝"," Wise "]}"#).unwrap();
    // Without the ones that stand twice and the built-in ones.
    assert_eq!(picked(&options, "customCycles customPaymentMethods"), r#"[[{"unit":"day","count":14},{"unit":"month","count":2}],["招行信用卡","Wise"]]"#);
    assert_eq!(picked(&store.list(), "customPaymentMethods"), r#"[["招行信用卡","Wise"]]"#);
    invalid(store.options(r#"{"customCycles":[{"unit":"hour","count":1}]}"#), "扣费周期无效");
    invalid(store.options(r#"{"customPaymentMethods":["  "]}"#), "付款方式无效");
    invalid(store.options(&format!(r#"{{"customCategories":["{}"]}}"#, "x".repeat(21))), "类型无效");
    let many = (0..31).map(|number| format!(r#""卡{number}""#)).collect::<Vec<_>>().join(",");
    invalid(store.options(&format!(r#"{{"customPaymentMethods":[{many}]}}"#)), "自定义付款方式最多 30 个，请先删掉不用的");

    let typed = store.options(r#"{"customCategories":["邮箱","邮箱","VPS"," 证书 "],"baseOptions":{"customCategories":[]}}"#).unwrap();
    assert_eq!(picked(&typed, "customCategories customPaymentMethods"), r#"[["邮箱","证书"],["招行信用卡","Wise"]]"#, "a call without a list keeps the saved one");
    store.options(r#"{"customCategories":["独立分类"],"baseOptions":{"customCategories":["邮箱","证书"]}}"#).unwrap();
    store.options(r#"{"customPaymentMethods":["新卡"],"baseOptions":{"customPaymentMethods":["招行信用卡","Wise"]}}"#).unwrap();
    // A window that saw the list before that, and one that does not say what it saw.
    let error = store.options(r#"{"customPaymentMethods":["旧窗口的卡"],"baseOptions":{"customPaymentMethods":["招行信用卡","Wise"]}}"#).unwrap_err();
    assert_eq!((error.status, picked(at(&error.details.unwrap(), "currentOptions"), "customPaymentMethods").as_str()), (Some(409), r#"[["新卡"]]"#));
    assert_eq!(store.options(r#"{"customCategories":[],"customPaymentMethods":["旧窗口的卡"]}"#).unwrap_err().status, Some(428));
    assert_eq!(picked(&store.list(), "customCategories customPaymentMethods"), r#"[["独立分类"],["新卡"]]"#);

    // Stripe is built in now: one that was added by hand (any capitals) is not offered twice. The record keeps its text.
    db.exec(r#"UPDATE subscription_settings SET value = '{"customCycles":[],"customPaymentMethods":["新卡","Stripe","stripe "],"customCategories":["独立分类"]}' WHERE key = 'options'"#).unwrap();
    assert_eq!(picked(&store.list(), "customPaymentMethods"), r#"[["新卡"]]"#);
    assert_eq!(string(&store.save(&sample(r#"{"paymentMethod":"stripe"}"#)).unwrap(), "paymentMethod"), "stripe");
    let typed = store.options(r#"{"customPaymentMethods":["新卡","STRIPE"],"baseOptions":{"customPaymentMethods":["新卡"]}}"#).unwrap();
    assert_eq!(picked(&typed, "customPaymentMethods"), r#"[["新卡"]]"#);
}

#[test]
fn balances() {
    let folder = Folder::new();
    let db = database(&folder);
    let store = Store(Subscriptions::new(&db));
    let set = |text: &str| store.0.set_wallet(&object(text));
    set(r#"{"method":"支付宝","balance":"120.456","currency":"CNY","asOf":"2026-03-01"}"#).unwrap();
    assert_eq!(store.wallets(), r#"[{"支付宝":{"balance":120.46,"currency":"CNY","asOf":"2026-03-01"}}]"#);
    let second_window = set(r#"{"method":"支付宝","balance":50,"currency":"CNY","asOf":"2026-03-02","base":null}"#).unwrap_err();
    assert_eq!((second_window.status, picked(&second_window.details.unwrap(), "wallets")), (Some(409), store.wallets()));
    set(r#"{"method":"支付宝","balance":50,"currency":"CNY","asOf":"2026-03-02","base":{"balance":120.46,"currency":"CNY","asOf":"2026-03-01"}}"#).unwrap();
    let paypal = |changes: &str| set(&json::stringify_obj(&with(&object(r#"{"method":"PayPal","balance":1,"currency":"USD","asOf":"2026-03-02"}"#), changes)));
    paypal(r#"{"balance":10}"#).unwrap();
    for (changes, message) in [
        (r#"{"balance":"abc"}"#, "余额无效"),
        (r#"{"currency":"EUR"}"#, "币种无效"),
        (r#"{"asOf":"2026-02-30"}"#, "校准日无效"),
        (r#"{"method":""}"#, "付款方式无效"),
        (r#"{"settled":["<b>|2026-03-20"]}"#, "余额内容无效"),
        (r#"{"owed":["item-0001"]}"#, "余额内容无效"),
    ] {
        invalid(paypal(changes), message);
    }
    // Early renewals already paid from the balance are kept once; those due and not confirmed yet as well.
    paypal(r#"{"settled":["item-0001|2026-03-20","item-0001|2026-03-20"],"base":{"balance":10,"currency":"USD","asOf":"2026-03-02"}}"#).unwrap();
    assert!(store.wallets().contains(r#""PayPal":{"balance":1,"currency":"USD","asOf":"2026-03-02","settled":["item-0001|2026-03-20"]}"#));
    paypal(r#"{"balance":-1,"owed":["item-0002|2026-02-20"]}"#).unwrap();
    assert!(store.wallets().contains(r#""PayPal":{"balance":-1,"currency":"USD","asOf":"2026-03-02","owed":["item-0002|2026-02-20"]}"#));
    set(r#"{"method":"PayPal","balance":null}"#).unwrap();
    assert_eq!(store.wallets(), r#"[{"支付宝":{"balance":50,"currency":"CNY","asOf":"2026-03-02"}}]"#);
    // The name JavaScript cannot use as a key is accepted and not kept.
    set(r#"{"method":"__proto__","balance":5,"currency":"CNY","asOf":"2026-03-02"}"#).unwrap();
    assert_eq!(store.wallets(), r#"[{"支付宝":{"balance":50,"currency":"CNY","asOf":"2026-03-02"}}]"#);
    // A broken value (a restored backup) reads as no balances.
    db.exec(r#"UPDATE subscription_settings SET value = '{"支付宝":{"balance":"x","currency":"CNY","asOf":"2026-03-02"},"卡":{"balance":5,"currency":"CNY","asOf":"<b>"}}' WHERE key = 'wallets'"#).unwrap();
    assert_eq!(store.wallets(), "[{}]");
}

const FIRST_TABLE: &str = "CREATE TABLE subscriptions (id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', amount REAL NOT NULL,
    currency TEXT NOT NULL, cycle_months INTEGER NOT NULL, start_date TEXT NOT NULL, category TEXT NOT NULL, color TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL, ends_on TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, extra_json TEXT NOT NULL DEFAULT '{}'";

#[test]
fn tables_of_older_versions() {
    let folder = Folder::new();
    // From before custom cycles.
    let first = Db::open(&folder.path("first.sqlite")).unwrap();
    first.exec(&format!("{FIRST_TABLE});
        INSERT INTO subscriptions VALUES('legacy-0001', '1Password', '', 35.88, 'USD', 12, '2022-05-18', '工具效率', '#2f6fde', 'active', '', 'x', 'x', '{{}}');")).unwrap();
    Subscriptions::prepare(&first).unwrap();
    let item = &Store(Subscriptions::new(&first)).items()[0];
    assert_eq!(picked(item, "cycleUnit cycleCount paymentMethod category provider autoRenew terms renewedThrough"), r#"["month",12,"","软件","",true,[],""]"#);

    // V3.128, with manual renewals and without what is renewed: manual rows count as renewed up to the upgrade day.
    let second = Db::open(&folder.path("second.sqlite")).unwrap();
    second.exec(&format!(r#"{FIRST_TABLE}, cycle_unit TEXT NOT NULL DEFAULT 'month', payment_method TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '',
        auto_renew INTEGER NOT NULL DEFAULT 1, price_changes_json TEXT NOT NULL DEFAULT '[]', stop_on TEXT NOT NULL DEFAULT '');
        INSERT INTO subscriptions(id, name, amount, currency, cycle_months, start_date, category, status, created_at, updated_at, auto_renew, price_changes_json)
          VALUES('manual-0001', 'example.com', 60, 'CNY', 12, '2020-03-01', '域名', 'active', 'x', 'x', 0, '[{{"from":"2023-03-01","amount":70,"once":false}}]'),
                ('auto-00001', 'VPS', 5, 'USD', 1, '2024-01-10', 'VPS', 'active', 'x', 'x', 1, '[]');"#)).unwrap();
    Subscriptions::prepare(&second).unwrap();
    let store = Store(Subscriptions::new(&second));
    let today = ots_server::store_fields::today();
    assert_eq!(picked(&store.find("manual-0001"), "renewedThrough priceChanges"), format!(r#"["{today}",[{{"from":"2023-03-01","amount":70,"once":false}}]]"#));
    assert_eq!(string(&store.find("auto-00001"), "renewedThrough"), "");
    // Opening it again does not move the date again.
    second.exec("UPDATE subscriptions SET renewed_through = '2021-03-01' WHERE id = 'manual-0001'").unwrap();
    Subscriptions::prepare(&second).unwrap();
    assert_eq!(string(&store.find("manual-0001"), "renewedThrough"), "2021-03-01");

    // Up to V3.216 the table refuses Turkish lira: it is copied once into one that takes them, with every row.
    let third = Db::open(&folder.path("third.sqlite")).unwrap();
    Subscriptions::prepare(&third).unwrap();
    let sql = |db: &Db| string(&db.get("SELECT sql FROM sqlite_master WHERE name = 'subscriptions'", &[]).unwrap().unwrap(), "sql");
    let old = sql(&third).replace("'CNY','USD','TRY'", "'CNY','USD'");
    third.exec("DROP TABLE subscriptions").unwrap();
    third.exec(&old).unwrap();
    assert!(sql(&third).contains("IN ('CNY','USD'))"));
    third.exec("INSERT INTO subscriptions(id, name, amount, currency, cycle_months, start_date, category, status, created_at, updated_at, payment_method, icon_image)
        VALUES('keep-00001', 'Old one', 12, 'USD', 1, '2024-01-10', '软件', 'active', 'x', 'x', 'PayPal', '')").unwrap();
    assert!(third.exec("UPDATE subscriptions SET currency = 'TRY'").unwrap_err().message.to_string().contains("CHECK"));
    Subscriptions::prepare(&third).unwrap();
    let store = Store(Subscriptions::new(&third));
    assert_eq!(store.items().iter().map(|item| picked(item, "id currency paymentMethod")).collect::<Vec<_>>(), [r#"["keep-00001","USD","PayPal"]"#]);
    let lira = store.save(&sample(r#"{"name":"YouTube Premium","amount":"104.99","currency":"TRY","paymentMethod":"App Store 土耳其区"}"#)).unwrap();
    assert_eq!(picked(&lira, "currency amount paymentMethod"), r#"["TRY",104.99,"App Store 土耳其区"]"#);
    assert_eq!(third.count("SELECT COUNT(*) AS count FROM sqlite_master WHERE name LIKE 'subscriptions%' AND type = 'table'").unwrap(), 1.0, "no copy left behind");
    Subscriptions::prepare(&third).unwrap();
    assert_eq!(store.items().len(), 2, "opening again changes nothing");
    store.0.set_wallet(&object(r#"{"method":"App Store 土耳其区","balance":"250","currency":"TRY","asOf":"2026-03-02"}"#)).unwrap();
    assert_eq!(store.wallets(), r#"[{"App Store 土耳其区":{"balance":250,"currency":"TRY","asOf":"2026-03-02"}}]"#);
}

#[test]
fn rows_that_never_went_through_a_save() {
    // A restored backup brings its own rows: dates and the color are checked again when read, so markup in them cannot reach
    // the page (it runs with the API token), and bad dates read as empty.
    let folder = Folder::new();
    let db = database(&folder);
    let markup = r#""><img src=x onerror=alert(1)>"#;
    let quoted = markup.replace('"', "\\\"");
    db.run("INSERT INTO subscriptions(id, name, amount, currency, cycle_months, cycle_unit, start_date, category, color, status, ends_on, stop_on,
          renewed_through, price_changes_json, terms_json, created_at, updated_at)
        VALUES('restored-01', 'VPS', 5, 'USD', 1, 'month', '2024-01-10', 'VPS', ?, 'cancelled', ?, 'not-a-date', ?, ?, ?, 'x', 'x')", &[
        (&format!("red;background:url(x){markup}")).into(),
        markup.into(),
        markup.into(),
        (&format!(r#"[{{"from":"{quoted}","amount":1,"once":false}},{{"from":"2024-03-10","amount":6,"once":false}}]"#)).into(),
        (&format!(r#"[{{"startDate":"{quoted}","until":"2024-01-10","amount":4,"currency":"USD","cycleUnit":"month","cycleCount":1}},
            {{"startDate":"2023-01-10","until":"2024-01-10","amount":4,"currency":"USD","cycleUnit":"month","cycleCount":1,"priceChanges":[{{"from":"{quoted}","amount":3}}]}}]"#)).into(),
    ]).unwrap();
    let item = &Store(Subscriptions::new(&db)).items()[0];
    assert_eq!(picked(item, "color endsOn stopOn renewedThrough startDate priceChanges"), r#"["","","","","2024-01-10",[{"from":"2024-03-10","amount":6,"once":false}]]"#);
    assert_eq!(list(item, "terms").iter().map(|term| picked(term, "startDate priceChanges")).collect::<Vec<_>>(), [r#"["2023-01-10",[]]"#]);
    assert!(!json::stringify_obj(item).contains("<img"));
}
