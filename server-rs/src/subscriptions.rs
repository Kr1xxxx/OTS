//! Renewals live only in the subscription tables. Orders, reports, search and the JSON data file never read them; the
//! hourly SQLite backup copies them with the rest of the database (subscription-store.js).
use crate::db::Db;
use crate::error::{Result, http_error};
use crate::js::{JsStr, Maybe, Obj, Value, date, json, number};
use crate::store_fields::{
    Field, add_months, bounded, cents, date_parts, decimal, fail, iso_date, iso_date_until, is_blank, looks_like_date, optional, text_of, today,
    transaction, valid_id,
};
use crate::{node, obj, regex};
use std::borrow::Cow;

/// Built-in types, each with its own icon and color on the page; the user can add their own.
const CATEGORIES: [&str; 6] = ["软件", "AI", "VPS", "域名", "云服务", "其他"];
/// Types renamed when the page grew from software subscriptions to all renewals.
const LEGACY_CATEGORIES: [(&str, &str); 1] = [("工具效率", "软件")];
/// TRY = Turkish lira (土耳其区 App Store). Adding a currency here also widens the table's CHECK (see
/// widen_currency_check), because SQLite cannot change a CHECK in place.
const CURRENCIES: [&str; 3] = ["CNY", "USD", "TRY"];
const CURRENCY_CHECK: &str = "currency IN ('CNY','USD','TRY')";
pub const DEFAULT_PAYMENT_METHODS: [&str; 8] = ["支付宝", "微信支付", "银行卡", "信用卡", "PayPal", "Stripe", "Apple Pay", "App Store 土耳其区"];
pub const DEFAULT_USD_CNY_RATE: f64 = 7.1;
const STATUSES: [&str; 2] = ["active", "cancelled"];
const MAX_CUSTOM_OPTIONS: usize = 30;
const MAX_ICON_IMAGE: usize = 60000;
const MAX_WALLETS: usize = 60;
const MAX_PRICE_CHANGES: usize = 240;
const MAX_TERMS: usize = 60;
const MAX_AMOUNT: f64 = 10_000_000.0;

const SCHEMA: &str = include_str!("sql/subscriptions.sql");

/// A custom method that is now built in (「Stripe」 typed in by hand before it was one, in any capitals) is not offered a
/// second time; records that use it keep their text.
fn is_built_in_method(method: &Value) -> bool {
    method.as_str().is_some_and(|text| {
        let key = text.trim().to_lower();
        DEFAULT_PAYMENT_METHODS.iter().any(|known| key == *known.to_lowercase())
    })
}

/// A picture the user chose for a record, already shrunk by the page: small PNG / JPEG / WebP data URLs only, checked again
/// when read so a restored backup cannot put anything else into an <img src>.
fn valid_icon_image(value: &str) -> bool {
    value.len() <= MAX_ICON_IMAGE && is_data_picture(value, 2)
}

/// `data:image/png;base64,…` with at most so many `=` at the end.
pub fn is_data_picture(value: &str, most_padding: usize) -> bool {
    let Some(data) = ["png", "jpeg", "webp"].iter().find_map(|kind| value.strip_prefix(&format!("data:image/{kind};base64,"))) else { return false };
    let bare = data.trim_end_matches('=');
    !bare.is_empty() && data.len() - bare.len() <= most_padding && bare.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

fn one_of(value: Field, allowed: &[&'static str], name: &str) -> Result<&'static str> {
    let found = value.and_then(Value::as_str).and_then(|text| allowed.iter().find(|known| *text == **known));
    found.copied().ok_or_else(|| http_error(400, format!("{name}无效")))
}

fn category(value: Field) -> Result<JsStr> {
    let renamed = value.map(Value::to_js_string).and_then(|text| LEGACY_CATEGORIES.iter().find(|(old, _)| text == *old));
    renamed.map_or_else(|| bounded(value, "类型", 20), |(_, new)| Ok((*new).into()))
}

// ---- balances ----

/// A date by form alone, `""` for anything else. Rows are checked when saved, but a restored backup brings its own rows (a
/// file from a synced folder or from someone else): dates the page reads as YYYY-MM-DD and the color it puts into a style
/// attribute are checked again when read, so such a row cannot carry markup into the page or break its date maths.
fn stored_date(value: Field) -> String {
    text_of(value).filter(|text| looks_like_date(text)).unwrap_or_default()
}

/// Balances the user keeps on a payment method (支付宝 余额, a prepaid card): the amount on one day; the page takes off the
/// charges paid with that method since then.
fn clean_wallet(input: &Obj) -> Result<Obj> {
    let balance = cents(decimal(input.get("balance")));
    if !(-10_000_000.0..=100_000_000.0).contains(&balance) {
        return fail("余额无效");
    }
    let settled = wallet_keys(input.get("settled"))?;
    let owed = wallet_keys(input.get("owed"))?;
    let currency = match input.get("currency") {
        None | Some(Value::Null) => "CNY",
        given => one_of(given, &CURRENCIES, "币种")?,
    };
    let as_of = iso_date_until(input.get("asOf"), "校准日", &add_months(&today(), 1, 0))?;
    Ok(wallet(balance, currency, as_of, settled, owed))
}

fn wallet(balance: f64, currency: &str, as_of: String, settled: Vec<Value>, owed: Vec<Value>) -> Obj {
    let mut wallet = obj! { "balance" => balance, "currency" => currency, "asOf" => as_of };
    for (name, keys) in [("settled", settled), ("owed", owed)] {
        if !keys.is_empty() {
            wallet.set(name, keys);
        }
    }
    wallet
}

/// Two lists of `id|date` keys the page keeps with a balance. settled: renewals confirmed early (charge date still ahead)
/// that the balance already paid when it was written down, so they are not taken a second time on their charge date. owed:
/// renewals due by then but not confirmed, one key per item with its first unpaid date; that money was still in the
/// balance, so those charges are taken once they are confirmed, although their date is not after the balance's.
fn wallet_keys(value: Field) -> Result<Vec<Value>> {
    let keys = match value {
        None | Some(Value::Null) => &[],
        Some(Value::Arr(keys)) if keys.len() <= 100 && keys.iter().all(valid_wallet_key) => keys.as_slice(),
        _ => return fail("余额内容无效"),
    };
    let mut once: Vec<Value> = Vec::new();
    for key in keys {
        if !once.contains(key) {
            once.push(key.clone());
        }
    }
    Ok(once)
}

fn valid_wallet_key(key: &Value) -> bool {
    text_of(Some(key)).is_some_and(|text| text.split_once('|').is_some_and(|(id, day)| valid_id(id, 8) && looks_like_date(day)))
}

/// JavaScript makes no key of this name when it is assigned: such a balance is accepted and not kept.
const NO_KEY: &str = "__proto__";

fn stored_wallets(text: Option<&JsStr>) -> Obj {
    let saved = text.and_then(|text| json::parse(text).ok());
    let keys = |value: Field| -> Vec<Value> {
        let listed = value.and_then(Value::as_arr).unwrap_or_default();
        listed.iter().filter(|key| valid_wallet_key(key)).take(100).cloned().collect()
    };
    let mut wallets = Obj::new();
    for (method, entry) in saved.as_ref().and_then(Value::as_obj).iter().flat_map(|saved| saved.iter()) {
        let (Some(balance), Ok(currency)) = (entry.get("balance").and_then(Value::as_num), one_of(entry.get("currency"), &CURRENCIES, "")) else { continue };
        let as_of = stored_date(entry.get("asOf"));
        if method.is_empty() || method.len16() > 40 || as_of.is_empty() || method == *NO_KEY {
            continue;
        }
        wallets.set(method, wallet(balance, currency, as_of, keys(entry.get("settled")), keys(entry.get("owed"))));
    }
    wallets
}

// ---- billing ----

/// A billing cycle is a count of days or months; weeks are stored as 7 days and years as 12 months.
#[derive(Clone, Copy, PartialEq)]
struct Cycle {
    unit: &'static str,
    count: i64,
}

fn clean_cycle(unit: Field, count: Field) -> Result<Cycle> {
    let unit = one_of(unit, &["day", "month"], "扣费周期")?;
    let most = if unit == "day" { 3650.0 } else { 120.0 };
    let count = count.number();
    if !number::is_integer(count) || !(1.0..=most).contains(&count) {
        return fail("扣费周期无效");
    }
    Ok(Cycle { unit, count: count as i64 })
}

/// Same schedule as the page: every charge is counted from the start date, so month ends do not drift. 0 is no day of its own.
fn clean_anchor_day(value: Field, start_date: &str, cycle: Cycle) -> Result<i64> {
    match value {
        None | Some(Value::Null) => Ok(0),
        Some(Value::Num(0.0)) => Ok(0),
        Some(Value::Num(day))
            if cycle.unit == "month" && number::is_integer(*day) && (1.0..=31.0).contains(day) && add_months(start_date, 0, *day as i64) == start_date =>
        {
            Ok(*day as i64)
        }
        _ => fail("扣费日无效"),
    }
}

fn day_number(text: &str) -> i64 {
    let (year, month, day) = date_parts(text);
    date::days_from_civil(year, month, day)
}

fn is_charge_date(start_date: &str, cycle: Cycle, date: &str, anchor_day: i64) -> bool {
    if date < start_date {
        return false;
    }
    if cycle.unit == "day" {
        return (day_number(date) - day_number(start_date)) % cycle.count == 0;
    }
    let ((start_year, start_month, _), (year, month, _)) = (date_parts(start_date), date_parts(date));
    let months = (year - start_year) * 12 + month - start_month;
    months % cycle.count == 0 && add_months(start_date, months, anchor_day) == date
}

/// Price changes per billing period: `once` overrides one charge (a period already paid at a different price), otherwise
/// the price holds from that charge date on until the next change.
fn clean_price_changes(value: Field, start_date: &str, cycle: Cycle, anchor_day: i64) -> Result<Value> {
    let entries = match value {
        None | Some(Value::Null) => &[],
        Some(Value::Arr(entries)) if entries.len() <= MAX_PRICE_CHANGES => entries.as_slice(),
        _ => return fail("周期价格无效"),
    };
    let mut changes: Vec<(String, bool, f64)> = Vec::new();
    for entry in entries {
        if !matches!(entry, Value::Obj(_) | Value::Arr(_)) {
            return fail("周期价格无效");
        }
        let mut from = iso_date(entry.get("from"), "周期价格日期")?;
        let amount = decimal(entry.get("amount"));
        if !(0.0..=MAX_AMOUNT).contains(&amount) {
            return fail("周期价格无效");
        }
        let once = entry.get("once") == Some(&Value::Bool(true));
        // A one-off price that is not on a charge date never applies; an onward one dated before the start applies from the
        // first charge, so it is stored there. Same effect, no dead entries, and records saved before this check still save.
        if once && !is_charge_date(start_date, cycle, &from, anchor_day) {
            continue;
        }
        if !once && *from < *start_date {
            from = start_date.into();
        }
        // A later entry for the same period and kind replaces an earlier one.
        match changes.iter_mut().find(|(day, kind, _)| *day == from && *kind == once) {
            Some(earlier) => earlier.2 = cents(amount),
            None => changes.push((from, once, cents(amount))),
        }
    }
    changes.sort_by(|a, b| (&a.0, a.1).cmp(&(&b.0, b.1)));
    let list = changes.into_iter().map(|(from, once, amount)| Value::Obj(obj! { "from" => from, "amount" => amount, "once" => once }));
    Ok(list.collect::<Vec<_>>().into())
}

/// Earlier settings, kept when the price, cycle, currency, payment method or type changed from a later period on: each
/// covers the charges from its own start date up to (not including) `until`, so the charges already made keep the price
/// and cycle they had at the time.
fn clean_terms(value: Field, start_date: &str) -> Result<Vec<Obj>> {
    let entries = match value {
        None | Some(Value::Null) => &[],
        Some(Value::Arr(entries)) if entries.len() <= MAX_TERMS => entries.as_slice(),
        _ => return fail("历史设置无效"),
    };
    let mut previous_until = String::new();
    let mut terms = Vec::new();
    for entry in entries {
        let Value::Obj(entry) = entry else { return fail("历史设置无效") };
        let amount = cents(decimal(entry.get("amount")));
        if !(amount > 0.0 && amount <= MAX_AMOUNT) {
            return fail("历史设置无效");
        }
        let cycle = clean_cycle(entry.get("cycleUnit"), entry.get("cycleCount"))?;
        let term_start = iso_date(entry.get("startDate"), "历史设置日期")?;
        let until = iso_date(entry.get("until"), "历史设置日期")?;
        let anchor_day = clean_anchor_day(entry.get("cycleAnchorDay"), &term_start, cycle)?;
        if until <= term_start || term_start < previous_until || *until > *start_date {
            return fail("历史设置无效");
        }
        let mut term = obj! {
            "startDate" => &term_start,
            "until" => &until,
            "amount" => amount,
            "currency" => one_of(entry.get("currency"), &CURRENCIES, "币种")?,
            "cycleUnit" => cycle.unit,
            "cycleCount" => cycle.count as f64,
        };
        if anchor_day != 0 {
            term.set("cycleAnchorDay", anchor_day as f64);
        }
        term.set("priceChanges", clean_price_changes(entry.get("priceChanges"), &term_start, cycle, anchor_day)?);
        term.set("paymentMethod", optional(entry.get("paymentMethod"), "付款方式", 40)?);
        term.set("category", category(entry.get("category"))?);
        terms.push(term);
        previous_until = until;
    }
    Ok(terms)
}

struct Item {
    id: String,
    name: JsStr,
    note: JsStr,
    amount: f64,
    currency: &'static str,
    cycle: Cycle,
    payment_method: JsStr,
    start_date: String,
    /// Any short label: a custom type deleted later stays on the records that used it.
    category: JsStr,
    provider: JsStr,
    /// Off for things renewed by hand, such as most domains; those are reminded earlier.
    auto_renew: bool,
    color: String,
    status: &'static str,
    /// A cancelled subscription keeps running until the charge date it would have renewed on.
    ends_on: String,
    anchor_day: i64,
    price_changes: Value,
    /// Planned last day: charges dated after it are not counted.
    stop_on: String,
    terms: Value,
    icon_image: String,
    /// Manual renewals: charges on or before this date were renewed by the user; a later one that is already due is overdue,
    /// not silently paid. Left out, the record keeps what it had.
    renewed_through: Option<String>,
    extra: String,
}

/// A date when the field says something, `""` otherwise.
fn date_or_empty(value: Field, name: &str) -> Result<String> {
    if value.truthy() { iso_date(value, name) } else { Ok(String::new()) }
}

fn clean_item(input: Field) -> Result<Item> {
    let Some(Value::Obj(input)) = input else { return fail("续费内容无效") };
    // Checked after rounding to cents: 0.004 would otherwise pass here and then hit the table's CHECK(amount > 0).
    let amount = cents(decimal(input.get("amount")));
    if !(amount > 0.0 && amount <= MAX_AMOUNT) {
        return fail("金额无效");
    }
    let status = match input.get("status") {
        None | Some(Value::Null) => "active",
        given => one_of(given, &STATUSES, "状态")?,
    };
    let icon_image = if is_blank(input.get("iconImage")) { JsStr::new() } else { input.get("iconImage").map(Value::to_js_string).unwrap_or_default() };
    let icon_image = match icon_image.as_str() {
        Some(picture) if picture.is_empty() || valid_icon_image(picture) => picture.to_string(),
        _ => return fail(if icon_image.len16() > MAX_ICON_IMAGE { "图标图片太大" } else { "图标图片无效" }),
    };
    let extra = match input.get("extra") {
        None | Some(Value::Null) => "{}".into(),
        Some(Value::Obj(extra)) => json::stringify_obj(extra),
        _ => return fail("附加信息无效"),
    };
    if JsStr::from(&extra).len16() > 4000 {
        return fail("附加信息无效");
    }
    let id = match input.get("id") {
        None => node::random_uuid(),
        Some(Value::Str(text)) if text.is_empty() => node::random_uuid(),
        given => bounded(given, "续费项标识", 64)?.to_string(),
    };
    if !valid_id(&id, 8) {
        return fail("续费项标识无效");
    }
    let color = match input.get("color") {
        None | Some(Value::Null) => "#7747ff".into(),
        given => bounded(given, "颜色", 7)?.to_string(),
    };
    if !valid_color(&color) {
        return fail("颜色无效");
    }
    // Records saved before custom cycles only carry cycleMonths (1 or 12).
    let cycle = if !input.has("cycleUnit") && !input.has("cycleCount") {
        clean_cycle(Some(&"month".into()), input.get("cycleMonths"))?
    } else {
        clean_cycle(input.get("cycleUnit"), input.get("cycleCount"))?
    };
    // Only a real boolean: the text "false" used to be stored as auto-renew on.
    let auto_renew = match input.get("autoRenew") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(on)) => *on,
        _ => return fail("续费方式无效"),
    };
    // A start date more than ten years ahead is a typing slip too.
    let start_date = iso_date_until(input.get("startDate"), "开始日期", &add_months(&today(), 120, 0))?;
    let terms = clean_terms(input.get("terms"), &start_date)?;
    let anchor_day = clean_anchor_day(input.get("cycleAnchorDay"), &start_date, cycle)?;
    // The first day the item was used, before any earlier settings.
    let first_start = terms.first().and_then(|term| text_of(term.get("startDate"))).unwrap_or_else(|| start_date.clone());
    let ends_on = if status == "cancelled" { iso_date(input.get("endsOn"), "到期日")? } else { String::new() };
    if !ends_on.is_empty() && ends_on < first_start {
        return fail("到期日不能早于开始日期");
    }
    let stop_on = date_or_empty(input.get("stopOn"), "预计停止时间")?;
    if !stop_on.is_empty() && stop_on < first_start {
        return fail("预计停止时间不能早于开始日期");
    }
    Ok(Item {
        id,
        name: bounded(input.get("name"), "名称", 80)?,
        note: optional(input.get("note"), "备注", 200)?,
        amount,
        currency: one_of(input.get("currency"), &CURRENCIES, "币种")?,
        cycle,
        payment_method: optional(input.get("paymentMethod"), "付款方式", 40)?,
        category: category(input.get("category"))?,
        provider: optional(input.get("provider"), "服务商", 40)?,
        auto_renew,
        color: color.to_ascii_lowercase(),
        status,
        ends_on,
        anchor_day,
        price_changes: clean_price_changes(input.get("priceChanges"), &start_date, cycle, anchor_day)?,
        start_date,
        stop_on,
        terms: terms.into_iter().map(Value::Obj).collect::<Vec<_>>().into(),
        icon_image,
        renewed_through: if input.has("renewedThrough") { Some(date_or_empty(input.get("renewedThrough"), "已续费日期")?) } else { None },
        extra,
    })
}

// ---- rows ----

fn valid_color(text: &str) -> bool {
    text.len() == 7 && text.starts_with('#') && text[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn json_list(text: Field) -> Vec<Value> {
    match text.and_then(Value::as_str).and_then(|text| json::parse(text).ok()) {
        Some(Value::Arr(list)) => list,
        _ => Vec::new(),
    }
}

fn dated(entries: &[Value]) -> Value {
    entries.iter().filter(|entry| !stored_date(entry.get("from")).is_empty()).cloned().collect::<Vec<_>>().into()
}

fn from_row(row: &Obj) -> Obj {
    let raw = |name: &str| row.get(name).cloned().unwrap_or(Value::Null);
    let terms: Vec<Value> = json_list(row.get("terms_json"))
        .into_iter()
        .filter(|term| !stored_date(term.get("startDate")).is_empty() && !stored_date(term.get("until")).is_empty())
        .map(|mut term| {
            if let Value::Obj(term) = &mut term
                && let Some(Value::Arr(changes)) = term.get("priceChanges")
            {
                let kept = dated(changes);
                term.set("priceChanges", kept);
            }
            term
        })
        .collect();
    let mut item = obj! {
        "id" => raw("id"),
        "name" => raw("name"),
        "note" => raw("note"),
        "amount" => raw("amount"),
        "currency" => raw("currency"),
        "cycleUnit" => raw("cycle_unit"),
        "cycleCount" => raw("cycle_months"),
        "paymentMethod" => raw("payment_method"),
        "startDate" => stored_date(row.get("start_date")),
        "category" => raw("category"),
        "color" => text_of(row.get("color")).filter(|color| valid_color(color)).unwrap_or_default(),
        "provider" => row.get("provider").text_or_empty(),
        "autoRenew" => row.get("auto_renew") != Some(&Value::Num(0.0)),
        "status" => raw("status"),
        "endsOn" => stored_date(row.get("ends_on")),
        "priceChanges" => dated(&json_list(row.get("price_changes_json"))),
        "stopOn" => stored_date(row.get("stop_on")),
        "terms" => terms,
        "renewedThrough" => stored_date(row.get("renewed_through")),
    };
    if row.get("cycle_anchor_day").is_some_and(|day| (1.0..=31.0).contains(&day.to_number())) {
        item.set("cycleAnchorDay", raw("cycle_anchor_day"));
    }
    if text_of(row.get("icon_image")).is_some_and(|picture| valid_icon_image(&picture)) {
        item.set("iconImage", raw("icon_image"));
    }
    item.set("createdAt", raw("created_at"));
    item.set("updatedAt", raw("updated_at"));
    item.set("extra", row.get("extra_json").and_then(Value::as_str).and_then(|text| json::parse(text).ok()).unwrap_or_else(|| Obj::new().into()));
    item
}

/// Tables made before a currency was added refuse it (CHECK(currency IN ('CNY','USD'))). SQLite cannot alter a CHECK, so the
/// table is copied once into one with the same columns and the wider CHECK, inside one transaction: either the new table
/// with every row is there, or the old one is left as it was.
fn widen_currency_check(db: &Db) -> Result<()> {
    let row = db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'subscriptions'", &[])?;
    let sql = row.as_ref().and_then(|row| row.get("sql")).text_or_empty().to_string();
    let Some(check) = regex!(r"CHECK\s*\(\s*currency\s+IN\s*\([^)]*\)\s*\)", "i").find(&sql) else { return Ok(()) };
    if sql.contains(CURRENCY_CHECK) {
        return Ok(());
    }
    let mut widened = sql.clone();
    widened.replace_range(check.range(), &format!("CHECK({CURRENCY_CHECK})"));
    if let Some(name) = regex!(r#"^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?"?subscriptions"?"#, "i").find(&widened) {
        widened.replace_range(name.range(), "CREATE TABLE subscriptions_widen");
    }
    transaction(db, || {
        db.exec("DROP TABLE IF EXISTS subscriptions_widen")?;
        db.exec(&widened)?;
        db.exec("INSERT INTO subscriptions_widen SELECT * FROM subscriptions")?;
        db.exec("DROP TABLE subscriptions")?;
        db.exec("ALTER TABLE subscriptions_widen RENAME TO subscriptions")
    })
}

// ---- the store ----

const FIND: &str = "SELECT * FROM subscriptions WHERE id = ?";

/// The user's own billing cycles, payment methods and types, offered next to the built-in ones.
const OPTIONS: [&str; 3] = ["customCycles", "customPaymentMethods", "customCategories"];

pub struct Subscriptions<'a> {
    db: &'a Db,
}

fn conflict<T>(row: &Obj) -> Result<T> {
    Err(http_error(409, "这一项在别处改过").details(obj! { "current" => from_row(row) }))
}

impl<'a> Subscriptions<'a> {
    /// Makes the tables and brings older ones up to date. Once per open database.
    pub fn prepare(db: &Db) -> Result<()> {
        db.exec(SCHEMA)?;
        // cycle_months holds the cycle count; cycle_unit says whether it counts days or months. terms_json: earlier settings of
        // a record (see clean_terms); old rows have none, so their history reads as before.
        db.add_missing_columns(
            "subscriptions",
            &[
                ("cycle_unit", "TEXT NOT NULL DEFAULT 'month'"),
                ("cycle_anchor_day", "INTEGER NOT NULL DEFAULT 0"),
                ("payment_method", "TEXT NOT NULL DEFAULT ''"),
                ("provider", "TEXT NOT NULL DEFAULT ''"),
                ("auto_renew", "INTEGER NOT NULL DEFAULT 1"),
                ("price_changes_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("stop_on", "TEXT NOT NULL DEFAULT ''"),
                ("terms_json", "TEXT NOT NULL DEFAULT '[]'"),
            ],
        )?;
        if db.add_missing_columns("subscriptions", &[("renewed_through", "TEXT NOT NULL DEFAULT ''")])? {
            // Manual renewals already on file were shown as renewed up to today, so that stays true; only a renewal that falls
            // due after the upgrade waits for the user's 「已续费」.
            db.run("UPDATE subscriptions SET renewed_through = ? WHERE auto_renew = 0", &[(&today()).into()])?;
        }
        db.add_missing_columns("subscriptions", &[("icon_image", "TEXT NOT NULL DEFAULT ''")])?;
        widen_currency_check(db)?;
        for (from, to) in LEGACY_CATEGORIES {
            db.run("UPDATE subscriptions SET category = ? WHERE category = ?", &[to.into(), from.into()])?;
        }
        Ok(())
    }

    /// The database has to be prepared.
    pub fn new(db: &'a Db) -> Self {
        Subscriptions { db }
    }

    fn setting(&self, key: &str) -> Result<Option<JsStr>> {
        let row = self.db.get("SELECT value FROM subscription_settings WHERE key = ?", &[key.into()])?;
        Ok(row.and_then(|row| row.get("value").and_then(Value::as_str).cloned()))
    }

    fn write_setting(&self, key: &str, value: &str) -> Result<()> {
        let sql = "INSERT INTO subscription_settings(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value";
        self.db.run(sql, &[key.into(), value.into()]).map(|_| ())
    }

    fn options(&self) -> Result<Obj> {
        let saved = self.setting("options")?.and_then(|text| json::parse(&text).ok()).unwrap_or(Value::Null);
        let list = |name: &str| saved.get(name).and_then(Value::as_arr).unwrap_or_default().to_vec();
        let methods: Vec<Value> = list("customPaymentMethods").into_iter().filter(|method| !is_built_in_method(method)).collect();
        Ok(obj! { "customCycles" => list("customCycles"), "customPaymentMethods" => methods, "customCategories" => list("customCategories") })
    }

    fn usd_cny_rate(&self) -> Result<f64> {
        let rate = self.setting("usd_cny_rate")?.map_or(f64::NAN, |text| number::string_to_number(&text.to_utf8()));
        Ok(if rate.is_finite() && rate > 0.0 { rate } else { DEFAULT_USD_CNY_RATE })
    }

    pub fn list(&self) -> Result<Obj> {
        let items: Vec<Value> = self.db.all("SELECT * FROM subscriptions ORDER BY created_at, id", &[])?.iter().map(|row| from_row(row).into()).collect();
        let texts = |list: &[&str]| Value::Arr(list.iter().map(|text| (*text).into()).collect());
        let mut answer = obj! {
            "ok" => true,
            "items" => items,
            "usdCnyRate" => self.usd_cny_rate()?,
            "categories" => texts(&CATEGORIES),
            "defaultPaymentMethods" => texts(&DEFAULT_PAYMENT_METHODS),
        };
        for (name, list) in self.options()?.iter() {
            answer.set(name, list);
        }
        answer.set("wallets", stored_wallets(self.setting("wallets")?.as_ref()));
        Ok(answer)
    }

    /// base: the version the page edited. restore: undo of a delete.
    pub fn save(&self, input: Field, base: Option<&JsStr>, restore: bool) -> Result<Obj> {
        transaction(self.db, || {
            let item = clean_item(input)?;
            let previous = self.db.get(FIND, &[(&item.id).into()])?;
            let version = |row: &Obj| row.get("updated_at").and_then(Value::as_str).cloned().unwrap_or_default();
            match &previous {
                Some(row) if restore || base.is_some_and(|base| *base != version(row)) => return conflict(row),
                None if base.is_some() && !restore => return Err(http_error(404, "这一项已在别处删除")),
                _ => {}
            }
            if restore {
                let deletion = self.db.get("SELECT deleted_version FROM subscription_deletions WHERE id = ?", &[(&item.id).into()])?;
                let deleted = deletion.as_ref().and_then(|row| row.get("deleted_version"));
                if deleted.is_none() || deleted != input.and_then(|input| input.get("updatedAt")) {
                    return Err(http_error(409, "这次删除已失效，不能撤销"));
                }
            }
            // The clock survives deletes and id reuse. Existing rows may predate this setting.
            let last_write = date::parse_or_zero(&self.setting("last_write_at")?.unwrap_or_default().to_utf8());
            let last_version = last_write.max(previous.as_ref().map_or(0, |row| date::parse_or_zero(&version(row).to_utf8())));
            let now = date::iso_string(date::now_ms().max(last_version + 1));
            self.write_setting("last_write_at", &now)?;
            self.db.run("DELETE FROM subscription_deletions WHERE id = ?", &[(&item.id).into()])?;
            // Undo after delete writes the same record back, so a valid original creation time is kept.
            let restored_at = text_of(input.and_then(|input| input.get("createdAt")))
                .filter(|at| at.len() > 10 && at.is_char_boundary(10) && looks_like_date(&at[..10]) && at[10..].starts_with('T') && date::parse(at).is_some());
            let created_at = previous.as_ref().and_then(|row| text_of(row.get("created_at"))).filter(|at| !at.is_empty());
            let created_at = created_at.or(restored_at).unwrap_or_else(|| now.clone());
            // A new manual renewal counts what is already due as paid (the user is recording what they have).
            let renewed_through = item.renewed_through.unwrap_or_else(|| match &previous {
                Some(row) => text_of(row.get("renewed_through")).unwrap_or_default(),
                None if item.auto_renew => String::new(),
                None => today(),
            });
            self.db.run(
                "
        INSERT INTO subscriptions(id, name, note, amount, currency, cycle_months, cycle_unit, payment_method, start_date, category, provider, auto_renew, color, status, ends_on, price_changes_json, stop_on, terms_json, renewed_through, created_at, updated_at, extra_json, cycle_anchor_day, icon_image)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, note = excluded.note, amount = excluded.amount, currency = excluded.currency,
          cycle_months = excluded.cycle_months, cycle_unit = excluded.cycle_unit, payment_method = excluded.payment_method, start_date = excluded.start_date, category = excluded.category,
          provider = excluded.provider, auto_renew = excluded.auto_renew, color = excluded.color, status = excluded.status, ends_on = excluded.ends_on,
          price_changes_json = excluded.price_changes_json, stop_on = excluded.stop_on, terms_json = excluded.terms_json, renewed_through = excluded.renewed_through,
          updated_at = excluded.updated_at, extra_json = excluded.extra_json, cycle_anchor_day = excluded.cycle_anchor_day, icon_image = excluded.icon_image
      ",
                &[
                    (&item.id).into(),
                    (&item.name).into(),
                    (&item.note).into(),
                    item.amount.into(),
                    item.currency.into(),
                    (item.cycle.count as f64).into(),
                    item.cycle.unit.into(),
                    (&item.payment_method).into(),
                    (&item.start_date).into(),
                    (&item.category).into(),
                    (&item.provider).into(),
                    f64::from(item.auto_renew).into(),
                    (&item.color).into(),
                    item.status.into(),
                    (&item.ends_on).into(),
                    (&json::stringify(&item.price_changes)).into(),
                    (&item.stop_on).into(),
                    (&json::stringify(&item.terms)).into(),
                    (&renewed_through).into(),
                    (&created_at).into(),
                    (&now).into(),
                    (&item.extra).into(),
                    (item.anchor_day as f64).into(),
                    (&item.icon_image).into(),
                ],
            )?;
            let row = self.db.get(FIND, &[(&item.id).into()])?.unwrap_or_default();
            Ok(obj! { "ok" => true, "item" => from_row(&row) })
        })
    }

    pub fn remove(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let id = bounded(input.get("id"), "续费项标识", 64)?;
            let Some(row) = self.db.get(FIND, &[(&id).into()])? else { return Err(http_error(404, "续费项不存在")) };
            let Some(base) = input.get("baseUpdatedAt").filter(|base| base.as_str().is_some()) else {
                return Err(http_error(428, "请刷新后再删除续费项"));
            };
            if row.get("updated_at") != Some(base) {
                return conflict(&row);
            }
            self.db.run("DELETE FROM subscriptions WHERE id = ?", &[(&id).into()])?;
            // Undo targets this deletion. If the same id is recreated and deleted again, its earlier snapshot stays invalid.
            let deleted_at = date::now_ms();
            self.db.run("DELETE FROM subscription_deletions WHERE deleted_at < ?", &[((deleted_at - date::DAY_MS) as f64).into()])?;
            let sql = "INSERT OR REPLACE INTO subscription_deletions(id, deleted_version, deleted_at) VALUES(?, ?, ?)";
            self.db.run(sql, &[(&id).into(), (&row.get("updated_at").text_or_empty()).into(), (deleted_at as f64).into()])?;
            Ok(obj! { "ok" => true, "deleted" => 1, "item" => from_row(&row) })
        })
    }

    pub fn set_rate(&self, input: &Obj) -> Result<Obj> {
        let rate = input.get("usdCnyRate").number();
        let value = number::round(rate * 10000.0) / 10000.0;
        if !(rate > 0.0 && rate <= 100.0 && value > 0.0) {
            return fail("汇率无效");
        }
        self.write_setting("usd_cny_rate", &number::number_to_string(value))?;
        Ok(obj! { "ok" => true, "usdCnyRate" => value })
    }

    /// One payment method's balance; balance null clears it. base is the entry the page last saw, so a second window that
    /// changed the same balance meanwhile is not overwritten.
    pub fn set_wallet(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let method = bounded(input.get("method"), "付款方式", 40)?;
            let mut wallets = stored_wallets(self.setting("wallets")?.as_ref());
            let current = wallets.get_js(&method).cloned();
            let shown = |value: Field| value.map_or(Cow::from("null"), |value| json::stringify(value).into());
            if input.has("base") && shown(input.get("base")) != shown(current.as_ref()) {
                return Err(http_error(409, "这个余额已在别处改过，请看最新的数再保存").details(obj! { "wallets" => wallets }));
            }
            if input.get("balance") == Some(&Value::Null) {
                wallets.remove(&method.to_utf8());
            } else if method == *NO_KEY {
                clean_wallet(input)?;
            } else {
                if current.is_none() && wallets.len() >= MAX_WALLETS {
                    return fail(format!("最多记 {MAX_WALLETS} 个余额"));
                }
                wallets.set(method, clean_wallet(input)?);
            }
            self.write_setting("wallets", &json::stringify_obj(&wallets))?;
            Ok(obj! { "ok" => true, "wallets" => wallets })
        })
    }

    /// A call that leaves a list out keeps what was saved for it.
    pub fn set_options(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let saved = self.options()?;
            let list = |name: &str, what: &str| -> Result<Vec<Value>> {
                match input.get(name).filter(|value| **value != Value::Null).or(saved.get(name)) {
                    Some(Value::Arr(list)) if list.len() <= MAX_CUSTOM_OPTIONS => Ok(list.clone()),
                    _ => fail(format!("自定义{what}最多 {MAX_CUSTOM_OPTIONS} 个，请先删掉不用的")),
                }
            };
            let (cycles_in, methods_in, categories_in) = (list(OPTIONS[0], "扣费周期")?, list(OPTIONS[1], "付款方式")?, list(OPTIONS[2], "类型")?);
            let mut cycles: Vec<Cycle> = Vec::new();
            for entry in &cycles_in {
                let cycle = clean_cycle(entry.get("unit"), entry.get("count"))?;
                if !cycles.contains(&cycle) {
                    cycles.push(cycle);
                }
            }
            let mut methods: Vec<Value> = Vec::new();
            for entry in &methods_in {
                let method = bounded(Some(entry), "付款方式", 40)?.into();
                if !methods.contains(&method) && !is_built_in_method(&method) {
                    methods.push(method);
                }
            }
            let mut own_categories: Vec<Value> = Vec::new();
            for entry in &categories_in {
                let category = bounded(Some(entry), "类型", 20)?;
                // An old type name is stored as its new one, so offering it as a custom type would never stick.
                let known = LEGACY_CATEGORIES.iter().any(|(old, _)| category == *old) || CATEGORIES.iter().any(|known| category == *known);
                let category = category.into();
                if !known && !own_categories.contains(&category) {
                    own_categories.push(category);
                }
            }
            for name in OPTIONS.into_iter().filter(|name| input.has(name)) {
                let Some(base @ Value::Arr(_)) = input.get("baseOptions").and_then(|base| base.get(name)) else {
                    return Err(http_error(428, "请刷新后再更改自定义选项"));
                };
                if Some(json::stringify(base)) != saved.get(name).map(json::stringify) {
                    return Err(http_error(409, "自定义选项已在别处更改，请根据最新列表重试").details(obj! { "currentOptions" => saved.clone() }));
                }
            }
            let cycles: Vec<Value> = cycles.iter().map(|cycle| obj! { "unit" => cycle.unit, "count" => cycle.count as f64 }.into()).collect();
            let options = obj! { "customCycles" => cycles, "customPaymentMethods" => methods, "customCategories" => own_categories };
            self.write_setting("options", &json::stringify_obj(&options))?;
            let mut answer = obj! { "ok" => true };
            for (name, list) in options.iter() {
                answer.set(name, list);
            }
            Ok(answer)
        })
    }
}
