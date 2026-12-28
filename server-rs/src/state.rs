//! The state of the page, orders and customers and everything else it keeps: written and read as a whole (server.js).
//!
//! `orders`, `customers` and `tracking_lookups` hold one row for each entry, with a few columns to search by and the whole
//! entry as JSON; every other key of the state is a row of `app_state`. A save writes only the rows that changed.
use crate::db::{Db, Row};
use crate::error::{Error, Result, http_error};
use crate::js::{JsStr, Maybe, Obj, Value, date, json, number};
use crate::storage::Storage;
use crate::store_fields::transaction;
use crate::{customer_ids, feishu_notify, feishu_settings, obj, regex, text, whatsapp};
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};

pub const BUCKETS: [&str; 3] = ["orders", "trashOrders", "deletedOrders"];

/// A state with what is known about it, complete: every list is there.
pub struct Payload {
    app: JsStr,
    version: JsStr,
    exported_at: JsStr,
    pub data: Obj,
}

/// What comes with the state in a save.
#[derive(Default)]
pub struct Save<'a> {
    /// The first import from the JSON file: no revision to compare, no receipt.
    pub migration: bool,
    pub base_revision: Option<&'a Value>,
    /// The page's number for this save, the same when it tries again.
    pub save_id: Option<&'a Value>,
    /// Merges and their undo: `[{ id, from, to, chats }]`
    pub customer_moves: &'a [Value],
    pub customer_deletes: &'a [Value],
    /// Everything is replaced (an import, the demo data, undoing either): nothing is read as a rename, and the chats stay
    /// with the names they have.
    pub no_guessing: bool,
}

/// Links of attachments: javascript:, vbscript:, file: and data: that is no picture would run in the app or read files of
/// this Mac when they are clicked, so they are emptied. Notes, http(s), the app's own pictures and pictures as data stay.
fn strip_unsafe_links(order: &mut Value) {
    let unsafe_link = regex!(
        r"^[\s\u0000-\u001f]*(?:javascript|vbscript|file|data(?![\s\u0000-\u001f]*:[\s\u0000-\u001f]*image\/(?:png|jpe?g|webp|avif|gif)[;,]))[\s\u0000-\u001f]*:",
        "i"
    );
    let Value::Obj(order) = order else { return };
    let Some(Value::Arr(attachments)) = order.get_mut("attachments") else { return };
    for item in attachments {
        let Value::Obj(item) = item else { continue };
        for key in ["link", "fileUrl", "thumbUrl"] {
            if item.get(key).and_then(Value::as_str).is_some_and(|link| unsafe_link.find(&link.to_utf8()).is_some()) {
                item.set(key, "");
            }
        }
    }
}

pub fn normalize(raw: Value) -> Result<Payload> {
    let in_envelope = matches!(raw.get("data").and_then(|data| data.get("orders")), Some(Value::Arr(_)));
    let (about, data) = match raw {
        Value::Obj(mut envelope) if in_envelope => {
            let data = envelope.remove("data");
            (envelope, data)
        }
        bare => (obj! { "version" => "legacy" }, Some(bare)),
    };
    let mut data = match data {
        Some(Value::Obj(data)) if matches!(data.get("orders"), Some(Value::Arr(_))) => data,
        _ => return Err(http_error(400, "数据里没有订单列表（orders），没有保存")),
    };
    for key in BUCKETS {
        if data.get(key).and_then(Value::as_arr).is_none() {
            data.set(key, Vec::new());
        }
    }
    if data.get("customers").and_then(Value::as_obj).is_none() {
        data.set("customers", Obj::new());
    }
    if data.get("trackingLookups").and_then(Value::as_arr).is_none() {
        data.set("trackingLookups", Vec::new());
    }
    for key in BUCKETS {
        if let Some(Value::Arr(orders)) = data.get_mut(key) {
            orders.iter_mut().for_each(strip_unsafe_links);
        }
    }
    let known = |key: &str, otherwise: &str| about.get(key).or_none().map_or(otherwise.into(), Value::to_js_string);
    Ok(Payload { app: known("app", "trade-order-system"), version: known("version", "sqlite-1"), exported_at: known("exportedAt", &date::now_iso()), data })
}

/// A state with nothing in it, for a first start without any data.
pub fn empty() -> Value {
    let data = obj! { "orders" => Vec::new(), "trashOrders" => Vec::new(), "deletedOrders" => Vec::new(), "customers" => Obj::new(), "trackingLookups" => Vec::new() };
    obj! { "app" => "trade-order-system", "version" => "sqlite-1", "data" => data }.into()
}

fn customers_of(data: &Obj) -> &Obj {
    data.get("customers").and_then(Value::as_obj).expect("normalize puts it there")
}

fn counts_of(data: &Obj) -> Obj {
    let mut counts = Obj::new();
    BUCKETS.iter().for_each(|key| counts.set(*key, data.get(key).items().len()));
    counts.set("customers", customers_of(data).len());
    counts.set("trackingLookups", data.get("trackingLookups").items().len());
    counts
}

/// The columns for money take only numbers: what is none ("1,200", "$500", an object) is the request's mistake. 422 names the
/// order and the field, and the page does not take it for a passing failure to try again every 3 seconds.
fn money(order: &Value, field: &str, label: &str) -> Result<f64> {
    let raw = order.get(field);
    let value = raw.or_none().map_or(0.0, Value::to_number);
    if value.is_finite() {
        return Ok(value);
    }
    let name = order.get("num").or_none().or(order.get("id").or_none()).map(|name| name.to_js_string().head(60)).unwrap_or_default();
    let name = if name.is_empty() { "未编号订单".into() } else { name };
    let shown = match raw {
        Some(raw @ (Value::Obj(_) | Value::Arr(_))) => json::stringify(raw).into(),
        _ => raw.text_or_empty(),
    };
    let message = text!("订单 ", name, " 的", label, "（", field, "）不是数字：", shown.head(40));
    Err(http_error(422, message).details(obj! { "orderNum" => name, "field" => field }))
}

/// An order on its way into the database.
struct Wanted<'a> {
    id: JsStr,
    bucket: &'static str,
    position: usize,
    order: &'a Value,
}

/// The orders of a save. What is wrong with one is a mistake of the request (422), not a failure of the server.
fn wanted_orders(data: &Obj) -> Result<Vec<Wanted<'_>>> {
    let mut wanted = Vec::new();
    let mut ids = HashSet::new();
    let mut nums = HashSet::new();
    for bucket in BUCKETS {
        for (position, order) in data.get(bucket).items().iter().enumerate() {
            let id = order.get("id").text_or_empty().trim();
            if id.is_empty() {
                return Err(http_error(422, format!("{bucket} contains an order without id")));
            }
            if !ids.insert(id.clone()) {
                return Err(http_error(422, text!("duplicate order id: ", id)));
            }
            let num = order.get("num").text_or_empty();
            if !num.is_empty() && !nums.insert(num.clone()) {
                let message = text!("订单号 ", num, " 重复：两张订单用了同一个订单号（含垃圾箱和已删除订单），请改掉其中一个");
                return Err(http_error(422, message).details(obj! { "duplicateNum" => num }));
            }
            money(order, "amount", "金额")?;
            money(order, "paidAmount", "已收")?;
            wanted.push(Wanted { id, bucket, position, order });
        }
    }
    Ok(wanted)
}

/// The rows of a table by their first column.
fn rows_by(db: &Db, key: &str, sql: &str) -> Result<IndexMap<JsStr, Row>> {
    Ok(db.all(sql, &[])?.into_iter().map(|row| (row.get(key).text_or_empty(), row)).collect())
}

/// Whether what is stored is already what should be.
fn is_same(row: Option<&Row>, text: &str, position: usize) -> bool {
    row.is_some_and(|row| row.get("data_json").text_or_empty() == *text && row.get("position").number() == position as f64)
}

fn write_orders(db: &Db, wanted: &[Wanted], stored: &IndexMap<JsStr, Row>) -> Result<()> {
    // No two orders may have the same number, and that is checked row by row: numbers that go away or change hands are
    // freed before the orders are written.
    let kept: HashSet<&JsStr> = wanted.iter().map(|order| &order.id).collect();
    for id in stored.keys().filter(|id| !kept.contains(id)) {
        db.run("DELETE FROM orders WHERE id = ?", &[id.into()])?;
    }
    for Wanted { id, order, .. } in wanted {
        let before = stored.get(id).map(|row| row.get("num").text_or_empty()).unwrap_or_default();
        if !before.is_empty() && before != order.get("num").text_or_empty() {
            db.run("UPDATE orders SET num = '' WHERE id = ?", &[id.into()])?;
        }
    }
    let sql = "INSERT INTO orders(
          id, bucket, position, num, client, country, order_month, stage,
          amount, paid_amount, currency, tracking_number, carrier, updated_at, data_json
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          bucket = excluded.bucket, position = excluded.position, num = excluded.num, client = excluded.client,
          country = excluded.country, order_month = excluded.order_month, stage = excluded.stage, amount = excluded.amount,
          paid_amount = excluded.paid_amount, currency = excluded.currency, tracking_number = excluded.tracking_number,
          carrier = excluded.carrier, updated_at = excluded.updated_at, data_json = excluded.data_json";
    for Wanted { id, bucket, position, order } in wanted {
        let text = json::stringify(order);
        let row = stored.get(id);
        if is_same(row, &text, *position) && row.is_some_and(|row| row.get("bucket") == Some(&Value::from(*bucket))) {
            continue;
        }
        let field = |name: &str| order.get(name).text_or_empty();
        let currency = order.get("currency").or_none().map_or("USD".into(), Value::to_js_string);
        db.run(
            sql,
            &[
                id.into(),
                (*bucket).into(),
                (*position).into(),
                (&field("num")).into(),
                (&field("client")).into(),
                (&field("country")).into(),
                (&field("orderMonth")).into(),
                (&field("stage")).into(),
                money(order, "amount", "金额")?.into(),
                money(order, "paidAmount", "已收")?.into(),
                (&currency).into(),
                (&field("trackingNumber")).into(),
                (&field("carrier")).into(),
                (&field("updated")).into(),
                (&text).into(),
            ],
        )?;
    }
    Ok(())
}

fn write_customers(db: &Db, customers: &Obj, stored: &IndexMap<JsStr, JsStr>) -> Result<()> {
    // Read back into an object, a customer of this name would vanish into its prototype and be deleted by the next save.
    if customers.has("__proto__") {
        return Err(http_error(422, "客户名称不可用：__proto__").details(obj! { "field" => "customers" }));
    }
    let sql = "INSERT INTO customers(name, country, email, contact, updated_at, data_json) VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          country = excluded.country, email = excluded.email, contact = excluded.contact, updated_at = excluded.updated_at,
          data_json = excluded.data_json";
    for (name, profile) in customers.iter() {
        let text = if matches!(profile, Value::Obj(_) | Value::Arr(_)) { json::stringify(profile) } else { "{}".into() };
        if stored.get(&name).is_some_and(|before| *before == *text) {
            continue;
        }
        let field = |key: &str| profile.get(key).text_or_empty();
        db.run(sql, &[(&name).into(), (&field("country")).into(), (&field("email")).into(), (&field("contact")).into(), (&field("updated")).into(), (&text).into()])?;
    }
    for name in stored.keys().filter(|name| customers.get_js(name).is_none()) {
        db.run("DELETE FROM customers WHERE name = ?", &[name.into()])?;
    }
    Ok(())
}

/// Moves the WhatsApp chats with the customers whose name changed. Returns what the merges of this save moved, so that their
/// undo can name exactly those chats.
fn move_chats(db: &Db, save: &Save, customers: &Obj, before: &IndexMap<JsStr, JsStr>, wanted: &[Wanted], orders_before: &IndexMap<JsStr, Row>) -> Result<Vec<Value>> {
    let is_kept = |name: &JsStr| customers.get_js(name).is_some();
    let mut profiles_before = Obj::new();
    for (name, text) in before {
        profiles_before.set(name.clone(), json::parse(text)?);
    }
    // A customer keeps its id when the name changes (customer_ids.rs): the same id under another name is a rename, whatever
    // else the save holds. A merge or its undo names its own move, down to the single chats: that one is not read a second
    // time here.
    let named: HashSet<JsStr> = save.customer_moves.iter().map(|merge| merge.get("from").text_or_empty()).collect();
    let mut renames = customer_ids::renames_by_id(&profiles_before, customers);
    renames.retain(|(from, _)| !named.contains(from));
    let renamed_from: HashSet<&JsStr> = renames.iter().map(|(from, _)| from).collect();
    let renamed_to: HashSet<&JsStr> = renames.iter().map(|(_, to)| to).collect();

    // What follows reads renames and merges out of the data for profiles without an id (saved by a version from before ids):
    // "old profile removed and its orders moved to a new name".
    let mut moves: IndexMap<JsStr, IndexSet<JsStr>> = IndexMap::new();
    let mut order_clients = HashSet::new();
    for Wanted { id, order, .. } in wanted.iter().filter(|_| !save.no_guessing) {
        let from = orders_before.get(id).map(|row| row.get("client").text_or_empty()).unwrap_or_default();
        let to = order.get("client").text_or_empty();
        order_clients.insert(to.clone());
        if from.is_empty() || from == to || renamed_from.contains(&from) || is_kept(&from) || !before.contains_key(&from) {
            continue;
        }
        // Every destination counts, even one without a profile: a split is never a rename.
        moves.entry(from).or_default().insert(to);
    }
    // A customer without orders leaves no order behind that moved: exactly one old name gone and exactly one new name added
    // in the same save is that rename. The page names deleted customers: their chats stay with the deleted name, where undo
    // or a restore finds them, and are never guessed into a rename of a customer added in the same save.
    let deleted: HashSet<JsStr> = save.customer_deletes.iter().map(|name| Some(name).text_or_empty()).collect();
    let removed: Vec<&JsStr> = before.keys().filter(|name| !is_kept(name) && !moves.contains_key(*name) && !deleted.contains(*name) && !renamed_from.contains(name)).collect();
    // A name an order moved to, or a merge, cannot also be the new name of a profile that went without moving any orders.
    let claimed = |name: &JsStr| {
        renamed_to.contains(name) || save.customer_moves.iter().any(|merge| merge.get("to").and_then(Value::as_str) == Some(name)) || moves.values().any(|targets| targets.contains(name))
    };
    let added: Vec<JsStr> = customers.iter().map(|(name, _)| name).filter(|name| !before.contains_key(name) && !claimed(name)).collect();
    if let ([removed], [added], false) = (&removed[..], &added[..], save.no_guessing) {
        moves.insert((*removed).clone(), IndexSet::from([added.clone()]));
    }

    whatsapp::rename_customers(db, &renames)?;
    // Merges arrive by name: a merged customer without orders leaves no order that moved, and the target is there already,
    // so neither guess above would see it. An undo names the chats, so those that were the target's own stay where they are.
    let mut moved = Vec::new();
    for merge in save.customer_moves {
        let (from, to) = (merge.get("from").text_or_empty(), merge.get("to").text_or_empty());
        if from.is_empty() || to.is_empty() || from == to || !is_kept(&to) {
            continue;
        }
        moves.shift_remove(&from);
        let chats = whatsapp::move_chats(db, &from, &to, merge.get("chats").and_then(Value::as_arr))?;
        moved.push(obj! { "id" => merge.get("id").text_or_empty(), "from" => from, "to" => to, "chats" => chats }.into());
    }
    for (from, targets) in &moves {
        let Some(to) = targets.first().filter(|_| targets.len() == 1 && !deleted.contains(from) && !order_clients.contains(from)) else { continue };
        // Ids have been matched above: an order that moves between two customers with ids is no rename.
        let both_have_ids = customer_ids::id_of(profiles_before.get_js(from)).is_some() && customer_ids::id_of(customers.get_js(to)).is_some();
        if is_kept(to) && !renamed_to.contains(to) && !both_have_ids {
            whatsapp::move_chats(db, from, to, None)?;
        }
    }
    Ok(moved)
}

fn write_lookups(db: &Db, lookups: &[Value]) -> Result<()> {
    let stored = rows_by(db, "id", "SELECT id, position, data_json FROM tracking_lookups")?;
    let sql = "INSERT INTO tracking_lookups(id, position, tracking_number, carrier, updated_at, data_json) VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          position = excluded.position, tracking_number = excluded.tracking_number, carrier = excluded.carrier,
          updated_at = excluded.updated_at, data_json = excluded.data_json";
    let mut kept = HashSet::new();
    for (position, item) in lookups.iter().enumerate() {
        let field = |name: &str| item.get(name).text_or_empty();
        let id = item.get("id").or_none().map_or_else(|| text!("lookup-", position.to_string(), "-", field("trackingNumber")), Value::to_js_string);
        let text = if item.truthy() { json::stringify(item) } else { "{}".into() };
        if !kept.insert(id.clone()) {
            let message = text!("物流查询记录 ID 重复：", id.head(80));
            return Err(http_error(422, message).details(obj! { "field" => "trackingLookups" }));
        }
        if is_same(stored.get(&id), &text, position) {
            continue;
        }
        let at = item.get("checkedAt").or_none().or(item.get("updated")).text_or_empty();
        db.run(sql, &[(&id).into(), position.into(), (&field("trackingNumber")).into(), (&field("carrier")).into(), (&at).into(), (&text).into()])?;
    }
    for id in stored.keys().filter(|id| !kept.contains(*id)) {
        db.run("DELETE FROM tracking_lookups WHERE id = ?", &[id.into()])?;
    }
    Ok(())
}

fn write_app_state(db: &Db, data: &Obj) -> Result<()> {
    let has_table = |key: &JsStr| BUCKETS.iter().any(|bucket| *key == **bucket) || *key == *"customers" || *key == *"trackingLookups";
    for (key, value) in data.iter().filter(|(key, _)| !has_table(key)) {
        let text = json::stringify(value);
        let stored = db.get("SELECT data_json FROM app_state WHERE key = ?", &[(&key).into()])?;
        if stored.is_none_or(|row| row.get("data_json").text_or_empty() != *text) {
            let sql = "INSERT INTO app_state(key, data_json) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET data_json = excluded.data_json";
            db.run(sql, &[(&key).into(), (&text).into()])?;
        }
    }
    for row in db.all("SELECT key FROM app_state", &[])? {
        let key = row.get("key").text_or_empty();
        if has_table(&key) || data.get_js(&key).is_none() {
            db.run("DELETE FROM app_state WHERE key = ?", &[(&key).into()])?;
        }
    }
    Ok(())
}

impl Storage {
    /// Writes a whole state, made complete by `normalize`. Returns the new revision, the counts, and the chats that merges moved.
    pub fn write_state(&mut self, payload: Payload, save: &Save) -> Result<Obj> {
        let db = self.database()?;
        // A save that arrived while its answer got lost is sent again under the same number: it gets the answer of the first
        // time. Compared by revision it would be a conflict, and a person with a single window would read that another one had
        // just saved.
        let save_id = save.save_id.and_then(Value::as_str).filter(|id| regex!("^[A-Za-z0-9_-]{8,100}$").find(&id.to_utf8()).is_some());
        let (revision, result) = transaction(db, || {
            let current = number::string_to_number(&self.metadata_or("revision", "0")?);
            if !save.migration {
                if let Some(id) = save_id
                    && *id == *self.metadata("last_save_id")?
                {
                    let receipt = json::parse(&self.metadata_or("last_save_result", "{}")?.into()).ok();
                    // A restore may bring back an old receipt: it counts only for the revision that is there now.
                    if let Some(Value::Obj(mut receipt)) = receipt.filter(|receipt| receipt.get("revision").and_then(Value::as_num) == Some(current)) {
                        receipt.set("duplicate", true);
                        return Ok((current, receipt));
                    }
                }
                let base = save.base_revision.number();
                let known = Some(current).filter(|current| number::is_integer(*current));
                if !number::is_safe_integer(base) || base < 0.0 {
                    return Err(Error { current_revision: known, ..http_error(428, "baseRevision is required") });
                }
                if base != current {
                    return Err(Error { current_revision: known, ..http_error(409, "state revision conflict") });
                }
            }
            let next = current + 1.0;
            let wanted = wanted_orders(&payload.data)?;
            let orders_before = rows_by(db, "id", "SELECT id, bucket, position, num, client, data_json FROM orders")?;
            write_orders(db, &wanted, &orders_before)?;
            let customers = customers_of(&payload.data);
            let customers_before = rows_by(db, "name", "SELECT name, data_json FROM customers")?;
            let customers_before = customers_before.into_iter().map(|(name, row)| (name, row.get("data_json").text_or_empty())).collect();
            write_customers(db, customers, &customers_before)?;
            let moved = move_chats(db, save, customers, &customers_before, &wanted, &orders_before)?;
            write_lookups(db, payload.data.get("trackingLookups").items())?;
            write_app_state(db, &payload.data)?;

            self.set_metadata("schema_version", "1")?;
            self.set_metadata("app", &payload.app.to_utf8())?;
            self.set_metadata("payload_version", &payload.version.to_utf8())?;
            self.set_metadata("exported_at", &payload.exported_at.to_utf8())?;
            self.set_metadata("revision", &number::number_to_string(next))?;
            self.set_metadata("last_saved_at", &date::now_iso())?;
            if save.migration {
                self.set_metadata("migrated_at", &date::now_iso())?;
            }
            let (expected, actual) = (counts_of(&payload.data), self.counts()?);
            if expected != actual {
                return Err(Error::new(format!("SQLite verification failed: expected {}, actual {}", json::stringify_obj(&expected), json::stringify_obj(&actual))));
            }
            let mut result = obj! { "revision" => next, "counts" => actual };
            if !moved.is_empty() {
                result.set("movedChats", moved);
            }
            if !save.migration {
                self.set_metadata("last_save_id", &save_id.map(|id| id.to_utf8()).unwrap_or_default())?;
                self.set_metadata("last_save_result", &save_id.map(|_| json::stringify_obj(&result)).unwrap_or_default())?;
            }
            Ok((next, result))
        })?;
        self.revision = revision;
        Ok(result)
    }

    /// The state in a database, this one or a backup.
    pub fn read_state(&self, db: &Db) -> Result<Obj> {
        let parsed = |row: &Row| json::parse(&row.get("data_json").text_or_empty());
        let mut data = Obj::new();
        for row in db.all("SELECT key, data_json FROM app_state", &[])? {
            let key = row.get("key").text_or_empty();
            let value = parsed(&row)?;
            // Assigned to an object, this name makes no key.
            if key != *"__proto__" {
                data.set(key, value);
            }
        }
        BUCKETS.iter().for_each(|bucket| data.set(*bucket, Vec::new()));
        let by_place = "SELECT bucket, data_json FROM orders
          ORDER BY CASE bucket WHEN 'orders' THEN 0 WHEN 'trashOrders' THEN 1 ELSE 2 END, position";
        for row in db.all(by_place, &[])? {
            let order = parsed(&row)?;
            if let Some(Value::Arr(orders)) = data.get_mut(&row.get("bucket").text_or_empty().to_utf8()) {
                orders.push(order);
            }
        }
        let mut customers = Obj::new();
        for row in db.all("SELECT name, data_json FROM customers ORDER BY name", &[])? {
            customers.set(row.get("name").text_or_empty(), parsed(&row)?);
        }
        data.set("customers", customers);
        let lookups = db.all("SELECT data_json FROM tracking_lookups ORDER BY position", &[])?;
        data.set("trackingLookups", lookups.iter().map(parsed).collect::<std::result::Result<Vec<_>, _>>()?);
        self.add_deliveries(db, &mut data);

        let about = |key: &str| {
            let row = db.get("SELECT value FROM metadata WHERE key = ?", &[key.into()]).ok().flatten();
            row.and_then(|row| row.get("value").map(Value::to_js_string)).filter(|value| !value.is_empty())
        };
        Ok(obj! {
            "app" => about("app").unwrap_or("trade-order-system".into()),
            "version" => about("payload_version").unwrap_or("sqlite-1".into()),
            "exportedAt" => about("exported_at").unwrap_or_else(|| date::now_iso().into()),
            "data" => data,
        })
    }

    /// Tells each order how its message to the Feishu group went. A backup from before those has no table for it.
    fn add_deliveries(&self, db: &Db, data: &mut Obj) {
        let rows = db.all("SELECT * FROM notification_deliveries", &[]).unwrap_or_default();
        if rows.is_empty() {
            return;
        }
        let chat_name = feishu_settings::read(&self.paths.feishu_settings).chat_name;
        let by_order: HashMap<JsStr, Row> = rows.into_iter().map(|row| (row.get("order_id").text_or_empty(), row)).collect();
        for bucket in BUCKETS {
            let Some(Value::Arr(orders)) = data.get_mut(bucket) else { continue };
            for order in orders {
                let Value::Obj(order) = order else { continue };
                let Some(row) = order.get("id").and_then(Value::as_str).and_then(|id| by_order.get(id)) else { continue };
                let mut delivery = obj! { "requested" => true };
                feishu_notify::delivery_fields(row, &chat_name).iter().for_each(|(name, value)| delivery.set(name, value));
                order.set("feishuNotification", delivery);
            }
        }
    }

    /// The state of the open database.
    pub fn current_state(&self) -> Result<Obj> {
        self.read_state(self.open_database()?)
    }

    /// The state with its revision, both from one moment: another process may write to the same folder.
    pub fn current_state_with_revision(&mut self) -> Result<Obj> {
        if let Some(database) = &self.database {
            database.exec("BEGIN")?;
        }
        let state = self.current_state();
        let revision = self.current_revision();
        if let Some(database) = &self.database {
            database.exec(if state.is_ok() { "COMMIT" } else { "ROLLBACK" })?;
        }
        let mut state = state?;
        state.set("revision", revision);
        Ok(state)
    }
}
