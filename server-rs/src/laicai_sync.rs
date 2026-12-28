//! Orders go to 来财 (the company's cloud CRM), one way: formal orders and their pictures (laicai-sync.js).
//!
//! Off until somebody turns it on. The formal orders that exist at that moment are noted as `old` and never sent; those that
//! turn up later are, also what was a quote or a draft then. After a restore, an import or the demo data it pauses until it is
//! turned on again. Demo orders are never sent. Orders are only read here, and nothing in 来财 is ever deleted. What is known
//! about each order lies in two tables of its own, not in the data of /api/save; the backups carry them.
//!
//! The `state` of an order:
//! - `old`: there before the sync, or a person said that 来财 has this very order: not sent
//! - `pending`: something is still to be sent
//! - `sent`: it is there (pictures may still be on their way, see `todo`)
//! - `needs-answer`: 来财 wants a person to choose; `result` says what
//! - `refused`: 来财 did not take it, `result.message` says why; sent again after a change or "try again"
//! - `left`: nothing more to send: deleted in OTS (`ots_deleted`) or in 来财 (`removed`), or back to a quote before it was sent
//!
//! `in_laicai`: `''` it has no such order, `maybe` sent without an answer, `yes`. `hash`: the content that was last answered.
//! What got no answer is sent again as it was: 来财 knows orders by their id, so it never becomes two.
use crate::attachments::Attachments;
use crate::db::{Bound, Db, Row as DbRow};
use crate::error::{Result, http_error};
use crate::js::{JsStr, Maybe, Obj, Value, json};
use crate::outbound::{Failure, JsonAnswer, Options};
use crate::storage::{SharedStorage, Storage};
use crate::store_fields::{Field, local_date_at, transaction};
use crate::{node, obj, regex};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const FORMAL_STAGES: [&str; 4] = ["production", "balance", "shipment", "done"];
const MAX_BATCH: usize = 20;
const MAX_BATCH_BYTES: usize = 200 * 1024;
const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const TRIAL_DAYS: i64 = 60;
const MINUTE: i64 = 60_000;
const ORDERS: &str = "ots/orders";

// ---- an order, as 来财 gets it ----

/// `String(value ?? '').trim()`
fn text(value: Field) -> JsStr {
    value.filter(|value| **value != Value::Null).map(|value| value.to_js_string().trim()).unwrap_or_default()
}

fn field(order: &Obj, name: &str) -> JsStr {
    text(order.get(name))
}

fn is_text(value: Field, wanted: &str) -> bool {
    value.and_then(Value::as_str).is_some_and(|value| *value == *wanted)
}

fn is_draft(order: &Obj) -> bool {
    order.get("isDraft") == Some(&Value::Bool(true)) || is_text(order.get("isDraft"), "true")
}

/// The page's demo orders are o1 to o14 and the demo data that comes with the app is demo-…; an order somebody makes is an o
/// with 13 digits of time.
pub fn is_demo_order(order: &Obj) -> bool {
    regex!(r"^(?:o\d{1,2}|demo-.*)$").find(&field(order, "id").to_utf8()).is_some()
}

fn is_formal(order: &Obj) -> bool {
    !is_draft(order) && FORMAL_STAGES.iter().any(|stage| is_text(order.get("stage"), stage)) && !is_demo_order(order)
}

/// Turned on for the first time, rather too many orders are noted as old: only what is clearly a quote or a draft is not. A
/// stage in an old spelling that the page corrects later would otherwise send an old order as a new one.
fn is_quote(order: &Obj) -> bool {
    is_draft(order) || ["", "quote", "sample"].contains(&&*field(order, "stage").to_utf8())
}

fn starting(value: Field, pattern: &regress::Regex) -> Option<JsStr> {
    let text = text(value);
    let text = text.to_utf8();
    pattern.find(&text).map(|found| text[found.range()].into())
}

fn day(value: Field) -> JsStr {
    starting(value, regex!(r"^\d{4}-\d{2}-\d{2}")).unwrap_or_default()
}

fn money(value: Field) -> f64 {
    Some(value.number()).filter(|number| number.is_finite()).unwrap_or(0.0)
}

fn items(value: Field<'_>) -> &[Value] {
    value.and_then(Value::as_arr).unwrap_or_default()
}

fn list(many: Field, one: Field) -> Vec<Value> {
    let texts: Vec<JsStr> = if items(many).is_empty() { vec![text(one)] } else { items(many).iter().map(|item| text(Some(item))).collect() };
    texts.into_iter().filter(|text| !text.is_empty()).map(Value::Str).collect()
}

fn join(parts: impl IntoIterator<Item = JsStr>, separator: &str) -> JsStr {
    let mut all = JsStr::new();
    for part in parts.into_iter().filter(|part| !part.is_empty()) {
        if !all.is_empty() {
            all.push_str(separator);
        }
        all.push(&part);
    }
    all
}

/// 来财 has no lines of goods: name, spec and quantity follow the lines of the order's detail. No unit prices, because not
/// everybody there may see amounts.
fn order_detail(order: &Obj) -> JsStr {
    let goods = items(order.get("items")).iter().map(|item| {
        let quantity = text(item.get("qty"));
        let mut times = JsStr::new();
        if !quantity.is_empty() {
            times.push_str("× ");
            times.push(&join([quantity, text(item.get("unit"))], " "));
        }
        join([text(item.get("name")), text(item.get("spec")), times], " ")
    });
    join(std::iter::once(field(order, "orderDetail")).chain(goods), "\n")
}

/// `text(a || b)`
fn either(a: Field, b: Field) -> JsStr {
    text(a.or_none().or(b))
}

fn customer_payload(order: &Obj, profile: &Obj) -> Obj {
    let first = |list: Vec<Value>| list.into_iter().next().unwrap_or_else(|| "".into());
    obj! {
        "id" => either(profile.get("id"), order.get("customerId")),
        "name" => field(order, "client"),
        "country" => either(profile.get("country"), order.get("country")),
        "contact" => first(list(profile.get("contacts"), profile.get("contact"))),
        "phones" => list(profile.get("phones"), profile.get("phone")),
        "emails" => list(profile.get("emails"), profile.get("email")),
        "address" => first(list(profile.get("addresses"), profile.get("address"))),
        "alibaba_id" => field(profile, "alibabaId"),
        "payment_channel" => field(profile, "paymentMethod"),
        "product_type" => field(profile, "productType"),
    }
}

pub fn order_payload(order: &Obj, profile: &Obj) -> Obj {
    let or = |text: JsStr, other: &str| if text.is_empty() { other.into() } else { text };
    let created_at = Some(day(order.get("createdAt"))).filter(|day| !day.is_empty()).unwrap_or_else(|| day(order.get("updated")));
    let shipments = items(order.get("shipments")).iter().filter_map(|item| {
        let number = text(item.get("trackingNumber"));
        let shipment = || obj! { "number" => &number, "carrier" => text(item.get("carrier")), "shipped_at" => day(item.get("shippedAt")) };
        (!number.is_empty()).then(|| shipment().into())
    });
    let mut payload = obj! {
        "id" => field(order, "id"),
        "num" => field(order, "num"),
        "created_at" => &created_at,
        "order_month" => starting(order.get("orderMonth"), regex!(r"^\d{4}-\d{2}")).unwrap_or_else(|| created_at.head(7)),
        "currency" => or(field(order, "currency"), "USD"),
        "amount" => money(order.get("amount")),
        "paid_amount" => money(order.get("paidAmount")),
        "stage" => order.get("stage").cloned(),
        "order_type" => or(field(order, "orderType"), "定金订单"),
        "payment_channel" => field(order, "paymentChannel"),
        "product_type" => field(order, "productType"),
        "owner" => field(order, "owner"),
        "shipments" => shipments.collect::<Vec<Value>>(),
        "detail" => order_detail(order),
        "note" => field(order, "note"),
        "urgent" => order.get("urgentOrder") == Some(&Value::Bool(true)),
        "latest_ship_date" => day(order.get("latestShipDate")),
        "customer_required_date" => day(order.get("customerRequiredDate")),
        "customer" => customer_payload(order, profile),
    };
    if !order.has("stage") {
        payload.remove("stage");
    }
    payload
}

/// 来财 looks at the customer only the first time. Later changes of the profile do not touch the order there, so they do not
/// count for one that was sent: a new phone number must not send all orders of that customer again.
fn fingerprint(payload: &Obj, in_laicai: &str) -> String {
    let mut payload = payload.clone();
    if in_laicai == "yes" {
        payload.remove("customer");
    }
    node::hex(&Sha256::digest(json::stringify_obj(&payload)))
}

/// The pictures that lie on this Mac; an attachment that is only a link is not sent.
fn picture_urls(order: &Obj) -> Vec<JsStr> {
    let mut urls: Vec<JsStr> = Vec::new();
    for item in items(order.get("attachments")) {
        let url = text(item.get("fileUrl"));
        if url.to_utf8().starts_with("/attachments/") && !urls.contains(&url) {
            urls.push(url);
        }
    }
    urls
}

fn picture_name(order: &Obj, url: &JsStr) -> JsStr {
    let item = items(order.get("attachments")).iter().find(|item| text(item.get("fileUrl")) == *url);
    let name = text(item.and_then(|item| item.get("name"))).head(100);
    if name.is_empty() { "image".into() } else { name }
}

// ---- what is known about each order ----

fn parse(text: Field) -> Obj {
    let parsed = text.and_then(Value::as_str).and_then(|text| json::parse(text).ok());
    parsed.as_ref().and_then(Value::as_obj).cloned().unwrap_or_default()
}

#[derive(Clone, Default)]
pub struct Row {
    id: JsStr,
    state: String,
    num: JsStr,
    client: JsStr,
    in_laicai: String,
    hash: String,
    result: Obj,
    answer: Obj,
    /// By address: `{ sha }` for a picture 来财 has, `{ problem }` for one it will not get.
    files: Obj,
    /// Pictures still to be sent
    todo: i64,
    tries: i64,
    next_try: i64,
    updated_at: i64,
}

impl Row {
    fn read(row: &DbRow) -> Row {
        let plain = |name: &str| row.get(name).text_or_empty().to_string();
        let number = |name: &str| row.get(name).number() as i64;
        Row {
            id: row.get("id").text_or_empty(),
            state: plain("state"),
            num: row.get("num").text_or_empty(),
            client: row.get("client").text_or_empty(),
            in_laicai: plain("in_laicai"),
            hash: plain("hash"),
            result: parse(row.get("result")),
            answer: parse(row.get("answer")),
            files: parse(row.get("files")),
            todo: number("todo"),
            tries: number("tries"),
            next_try: number("next_try"),
            updated_at: number("updated_at"),
        }
    }

    fn result_is(&self, status: &str) -> bool {
        is_text(self.result.get("status"), status)
    }

    fn has_picture(&self) -> bool {
        self.in_laicai == "yes" && self.todo > 0 && ["sent", "needs-answer", "refused"].contains(&self.state.as_str())
    }

    fn is_waiting(&self) -> bool {
        ["pending", "needs-answer", "refused"].contains(&self.state.as_str()) || (self.state == "sent" && self.todo > 0)
    }

    /// Somebody already entered an order with this number in 来财: most likely this very one, so a person may say so. One that
    /// was linked long ago and now ran into another's number does not count.
    fn same_number(&self) -> bool {
        self.state == "refused" && is_text(self.result.get("error"), "num_taken") && self.in_laicai != "yes"
    }

    fn problems(&self) -> Vec<Value> {
        self.files.values().filter_map(|file| file.get("problem").or_none().cloned()).collect()
    }

    fn view(&self) -> Obj {
        let mut view = obj! {
            "id" => &self.id,
            "num" => &self.num,
            "client" => &self.client,
            "state" => &self.state,
            "ask" => if self.state == "needs-answer" { self.result.get("status").cloned().into() } else { Value::from("") },
            "message" => field(&self.result, "message"),
        };
        for name in ["candidates", "conflicts"] {
            if let Some(value) = self.result.get(name).or_none() {
                view.set(name, value);
            }
        }
        if self.in_laicai == "maybe" {
            view.set("unsure", true);
        }
        if self.same_number() {
            view.set("sameNumber", true);
        }
        view.set("pictureProblems", self.problems());
        view
    }
}

struct Store<'a>(&'a Db);

impl Store<'_> {
    fn prepare(db: &Db) -> Result<()> {
        db.exec(include_str!("sql/laicai_sync.sql"))
    }

    fn mode(&self) -> Result<String> {
        let row = self.0.get("SELECT value FROM laicai_sync_meta WHERE key = 'mode'", &[])?;
        Ok(row.and_then(|row| Some(row.get("value")?.to_js_string().to_string())).unwrap_or_default())
    }

    fn set_mode(&self, mode: &str) -> Result<()> {
        self.0.run("INSERT OR REPLACE INTO laicai_sync_meta(key, value) VALUES('mode', ?)", &[mode.into()]).map(drop)
    }

    fn rows(&self) -> Result<Vec<Row>> {
        Ok(self.0.all("SELECT * FROM laicai_sync_orders ORDER BY updated_at DESC, id", &[])?.iter().map(Row::read).collect())
    }

    fn row(&self, id: &JsStr) -> Result<Option<Row>> {
        Ok(self.0.get("SELECT * FROM laicai_sync_orders WHERE id = ?", &[id.into()])?.as_ref().map(Row::read))
    }

    fn put(&self, row: &Row) -> Result<()> {
        let [result, answer, files] = [&row.result, &row.answer, &row.files].map(json::stringify_obj);
        let number = |number: i64| Bound::from(number as f64);
        let values = [
            (&row.id).into(),
            (&row.state).into(),
            (&row.num).into(),
            (&row.client).into(),
            (&row.in_laicai).into(),
            (&row.hash).into(),
            (&result).into(),
            (&answer).into(),
            (&files).into(),
            number(row.todo),
            number(row.tries),
            number(row.next_try),
            number(row.updated_at),
        ];
        let sql = "INSERT OR REPLACE INTO laicai_sync_orders(id, state, num, client, in_laicai, hash, result, answer, files, todo, tries, next_try, updated_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
        self.0.run(sql, &values).map(drop)
    }

    fn order_from(row: &DbRow) -> Obj {
        let mut order = parse(row.get("data_json"));
        order.set("id", row.get("id").cloned());
        order
    }

    /// Every order with its bucket.
    fn orders(&self) -> Result<Vec<(JsStr, Obj)>> {
        let rows = self.0.all("SELECT id, bucket, data_json FROM orders ORDER BY bucket, position", &[])?;
        Ok(rows.iter().map(|row| (row.get("bucket").text_or_empty(), Self::order_from(row))).collect())
    }

    fn order(&self, id: &JsStr) -> Result<Option<Obj>> {
        Ok(self.0.get("SELECT id, data_json FROM orders WHERE id = ? AND bucket = 'orders'", &[id.into()])?.as_ref().map(Self::order_from))
    }

    /// A name that differs only in capitals from the one of the profile is the same customer (the page thinks so too).
    fn payload(&self, order: &Obj) -> Result<Obj> {
        let client = field(order, "client");
        let find = |sql: &str| self.0.get(sql, &[(&client).into()]);
        let exact = find("SELECT data_json FROM customers WHERE name = ?")?;
        let row = if exact.is_some() { exact } else { find("SELECT data_json FROM customers WHERE name = ? COLLATE NOCASE")? };
        Ok(order_payload(order, &row.map(|row| parse(row.get("data_json"))).unwrap_or_default()))
    }
}

// ---- sending ----

/// Sends a request to 来财 with the login: the path, and what else it needs.
pub type Send = dyn Fn(&str, &Options) -> std::result::Result<JsonAnswer, Failure> + std::marker::Send + Sync;

pub struct Timing {
    /// From a save until its orders go out
    pub delay_ms: i64,
    /// Before the second try, the third, …
    pub retry_ms: Vec<i64>,
    pub tick_ms: i64,
    pub now: Box<dyn Fn() -> i64 + std::marker::Send + Sync>,
}

impl Default for Timing {
    fn default() -> Self {
        Timing { delay_ms: 10_000, retry_ms: [1, 2, 5, 10, 30, 60].map(|minutes| minutes * MINUTE).into(), tick_ms: 5 * MINUTE, now: Box::new(crate::js::date::now_ms) }
    }
}

/// What this run of the server knows. Where both are needed, the storage is locked first and this after it.
#[derive(Default)]
struct Run {
    /// When the thread that sends starts its next round.
    due: Option<Instant>,
    /// Orders were saved: compare them with the rows soon, also while the sync is off or paused.
    mark_soon: bool,
    busy: bool,
    /// The rows may be behind the orders.
    dirty: bool,
    /// Why nothing is sent until a person does something: `login`, `not_admin`, `old_version`.
    stopped: &'static str,
    offline_tries: i64,
    offline_until: i64,
    limited_until: i64,
}

/// What a restore keeps: 来财 does not go back in time with the backup.
pub struct Kept {
    mode: String,
    rows: Vec<Row>,
}

/// An order on its way.
struct Due {
    id: JsStr,
    payload: Obj,
    /// With what a person answered.
    sent: Obj,
}

enum Next {
    /// Off, stopped or waiting
    Halt,
    Nothing,
    /// Something was settled without 来财: look again.
    Again,
    Orders(Vec<Due>),
}

pub struct LaicaiSync {
    storage: SharedStorage,
    send: Box<Send>,
    attachments: Attachments,
    timing: Timing,
    run: Mutex<Run>,
    woken: Condvar,
}

/// At most 20 orders at once, and not too many bytes.
fn take_batch(payloads: Vec<Due>) -> (Vec<Due>, Vec<Due>) {
    let mut bytes = 0;
    let fits = |(index, due): &(usize, &Due)| {
        bytes += json::stringify_obj(&due.sent).len();
        bytes <= MAX_BATCH_BYTES || *index == 0
    };
    let count = payloads.iter().take(MAX_BATCH).enumerate().take_while(fits).count();
    let mut batch = payloads;
    let rest = batch.split_off(count);
    (batch, rest)
}

/// The answers by the id of their order; of two for one order the last counts.
fn results_of(data: &Value) -> HashMap<JsStr, &Obj> {
    let results = items(data.get("results")).iter().filter_map(Value::as_obj);
    results.filter_map(|result| Some((result.get("id")?.as_str()?.clone(), result))).collect()
}

fn known_id(id: &JsStr) -> bool {
    regex!("^[A-Za-z0-9_-]{1,64}$").find(&id.to_utf8()).is_some()
}

impl LaicaiSync {
    /// Starts the thread that sends.
    pub fn start(storage: SharedStorage, attachments: Attachments, timing: Timing, send: Box<Send>) -> Arc<LaicaiSync> {
        let sync = Arc::new(LaicaiSync { storage, send, attachments, timing, run: Mutex::new(Run { dirty: true, ..Run::default() }), woken: Condvar::new() });
        std::thread::spawn({
            let sync = sync.clone();
            move || sync.work()
        });
        sync
    }

    fn state(&self) -> MutexGuard<'_, Run> {
        self.run.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn now(&self) -> i64 {
        (self.timing.now)()
    }

    fn wait(&self, tries: i64) -> i64 {
        let waits = &self.timing.retry_ms;
        waits.get((tries.max(1) as usize).min(waits.len()) - 1).copied().unwrap_or(MINUTE)
    }

    fn store<'a>(&self, storage: &'a mut Storage) -> Result<Store<'a>> {
        // The message is complete with an empty name: 数据库暂不可用.
        storage.store("", Store::prepare).map(Store)
    }

    /// Nothing that goes wrong here may disturb a save or a restore: it is written down, and that is all.
    fn quietly<T>(what: Result<T>) -> Option<T> {
        what.inspect_err(|error| eprintln!("来财同步：{}", error.message)).ok()
    }

    fn fresh(&self, order: &Obj, state: &str) -> Row {
        Row { id: field(order, "id"), state: state.into(), num: field(order, "num"), client: field(order, "client"), updated_at: self.now(), ..Row::default() }
    }

    fn mark_old(&self, s: &Store) -> Result<()> {
        for (_, order) in s.orders()? {
            let row = self.fresh(&order, "old");
            if !is_quote(&order) && !is_demo_order(&order) && s.row(&row.id)?.is_none() {
                s.put(&row)?;
            }
        }
        Ok(())
    }

    /// Compares the rows with the orders as they are now: new and changed ones become `pending`, deleted ones `left`. Only
    /// rows that change are written.
    fn mark(&self, s: &Store) -> Result<()> {
        self.state().dirty = false;
        transaction(s.0, || {
            let here: Vec<(JsStr, Obj)> = s.orders()?.into_iter().filter(|(bucket, _)| *bucket == *"orders").map(|(_, order)| (field(&order, "id"), order)).collect();
            let by_id: HashMap<&JsStr, &Obj> = here.iter().map(|(id, order)| (id, order)).collect();
            let mut rows = s.rows()?;
            let known: std::collections::HashSet<JsStr> = rows.iter().map(|row| row.id.clone()).collect();
            rows.extend(here.iter().filter(|(id, order)| is_formal(order) && !known.contains(id)).map(|(_, order)| self.fresh(order, "new")));
            for row in rows.iter().filter(|row| row.state != "old") {
                let order = by_id.get(&row.id).copied();
                let mut next = row.clone();
                next.todo = order.map_or(0, |order| picture_urls(order).iter().filter(|url| row.files.get_js(url).is_none()).count() as i64);
                let mut answer_gone = false;
                match order {
                    Some(order) if is_formal(order) => {
                        next.num = field(order, "num");
                        next.client = field(order, "client");
                        let changed = row.hash != fingerprint(&s.payload(order)?, &row.in_laicai);
                        if changed || (row.in_laicai.is_empty() && row.state == "left") {
                            next.state = "pending".into();
                        }
                        // The answer was for the order as it was. Changed again, 来财 has to ask again.
                        answer_gone = changed && !row.answer.is_empty();
                        if answer_gone {
                            next.answer = Obj::new();
                        } else if row.result_is("ots_deleted") {
                            next.state = "sent".into();
                            next.result = Obj::new();
                        }
                        if next.state == "pending" && row.state != "pending" {
                            next.tries = 0;
                            next.next_try = 0;
                        }
                    }
                    _ if row.in_laicai.is_empty() => next.state = "left".into(),
                    Some(_) if row.state == "pending" => next.state = if row.in_laicai == "yes" { "sent" } else { "left" }.into(),
                    Some(_) => {}
                    None => {
                        next.state = "left".into();
                        if !row.result_is("removed") {
                            next.result = obj! { "status" => "ots_deleted" };
                        }
                    }
                }
                let same = next.state == row.state && next.num == row.num && next.client == row.client && next.todo == row.todo;
                if !same || row.state == "new" || answer_gone {
                    s.put(&next)?;
                }
            }
            Ok(())
        })
    }

    /// Whether something may be sent now.
    fn ready(&self, s: &Store) -> Result<bool> {
        let on = s.mode()? == "on";
        let run = self.state();
        Ok(on && run.stopped.is_empty() && self.now() >= run.offline_until.max(run.limited_until))
    }

    /// Sends one request. Nothing: this round is over (no network, too often, log in, update), and when to come back is noted.
    fn ask(&self, path: &str, options: &Options) -> Option<JsonAnswer> {
        let answer = (self.send)(path, options).unwrap_or(JsonAnswer { status: 0, data: Value::Null });
        let (status, data) = (answer.status, &answer.data);
        // 来财 always says `ok`. Without it somebody on the way answered (a firewall's page, a failed relay): that is no
        // connection for the moment and not a refusal.
        let theirs = data.get("ok").is_some_and(|ok| ok.as_bool().is_some());
        let mut run = self.state();
        // 403 forbidden: the login is fine, but this account is no administrator there, so logging in again would not help.
        if status == 403 && is_text(data.get("error"), "forbidden") {
            run.stopped = "not_admin";
        } else if status == 401 || (status == 403 && theirs) {
            run.stopped = "login";
        } else if status == 426 {
            run.stopped = "old_version";
        } else if status == 429 {
            let seconds = Some(data.get("retry_after_s").number()).filter(|seconds| !seconds.is_nan() && *seconds != 0.0).unwrap_or(600.0);
            run.limited_until = self.now() + (seconds.clamp(1.0, 3600.0) * 1000.0) as i64;
        } else if !theirs || status >= 500 || status == 408 || (status == 404 && path == ORDERS) {
            // A route that is not there at all (来财 is not that far yet) counts as no connection too. A picture that does
            // not go through waits by itself: the other pictures and the orders go on.
            if path != ORDERS {
                return Some(JsonAnswer { status: 0, data: Value::Null });
            }
            run.offline_tries += 1;
            run.offline_until = self.now() + self.wait(run.offline_tries);
        } else {
            run.stopped = "";
            run.offline_tries = 0;
            run.offline_until = 0;
            return Some(answer);
        }
        None
    }

    fn ask_orders(&self, orders: &[Due], dry_run: bool) -> Option<JsonAnswer> {
        let orders: Vec<Value> = orders.iter().map(|due| due.sent.clone().into()).collect();
        let body = json::stringify_obj(&obj! { "v" => 1, "dry_run" => dry_run, "orders" => orders });
        let headers = vec![("Content-Type", "application/json".into()), ("Content-Length", body.len().to_string())];
        self.ask(ORDERS, &Options { method: "POST", headers, body: Some(body.as_bytes()), timeout: Duration::from_secs(60), deadline: Duration::from_secs(90), ..Options::default() })
    }

    fn settle(&self, s: &Store, due: &Due, result: &Obj) -> Result<()> {
        let Some(row) = s.row(&due.id)? else { return Ok(()) };
        let mut next = Row { tries: 0, next_try: 0, updated_at: self.now(), result: result.clone(), ..row.clone() };
        let status = result.get("status").and_then(Value::as_str).map(|status| status.to_string()).unwrap_or_default();
        let (state, in_laicai, keeps_answer) = match status.as_str() {
            "created" | "updated" | "same" => ("sent", "yes", false),
            "conflict" => ("needs-answer", "yes", false),
            // After the customer it may ask whether it is the same order: both answers go along until the order is taken.
            "customer_choice" | "possible_duplicate" => ("needs-answer", "", true),
            "removed" => ("left", "yes", false),
            "refused" => ("refused", if row.in_laicai == "yes" { "yes" } else { "" }, false),
            _ => {
                next.result = row.result;
                next.tries = row.tries + 1;
                next.next_try = self.now() + self.wait(next.tries);
                ("pending", row.in_laicai.as_str(), true)
            }
        };
        next.state = state.into();
        next.in_laicai = in_laicai.into();
        if !keeps_answer {
            next.answer = Obj::new();
        }
        if state != "pending" {
            next.hash = fingerprint(&due.payload, in_laicai);
        }
        s.put(&next)?;
        self.state().dirty = true;
        Ok(())
    }

    fn next_orders(&self) -> Result<Next> {
        let mut storage = self.storage.lock();
        let Ok(s) = self.store(&mut storage) else { return Ok(Next::Halt) };
        if !self.ready(&s)? {
            return Ok(Next::Halt);
        }
        if self.state().dirty {
            self.mark(&s)?;
        }
        let mut due = Vec::new();
        for row in s.rows()?.iter().rev().filter(|row| row.state == "pending" && row.next_try <= self.now()) {
            if let Some(order) = s.order(&row.id)?.filter(is_formal) {
                let payload = s.payload(&order)?;
                let mut sent = payload.clone();
                row.answer.iter().for_each(|(name, value)| sent.set(name, value));
                due.push(Due { id: field(&payload, "id"), payload, sent });
            }
        }
        if let Some(odd) = due.iter().find(|due| !known_id(&due.id)) {
            self.settle(&s, odd, &obj! { "status" => "refused", "message" => "这张单的内部编号来财不认，复制成一张新单再试" })?;
            return Ok(Next::Again);
        }
        let (batch, _) = take_batch(due);
        for due in &batch {
            if let Some(row) = s.row(&due.id)?.filter(|row| row.in_laicai.is_empty()) {
                s.put(&Row { in_laicai: "maybe".into(), ..row })?;
            }
        }
        Ok(if batch.is_empty() { Next::Nothing } else { Next::Orders(batch) })
    }

    /// Whether 来财 answered.
    fn send_orders(&self, batch: &[Due]) -> Result<bool> {
        let Some(answer) = self.ask_orders(batch, false) else { return Ok(false) };
        let mut storage = self.storage.lock();
        let Ok(s) = self.store(&mut storage) else { return Ok(false) };
        let results = results_of(&answer.data);
        let said = text(answer.data.get("message"));
        let refused = obj! { "status" => "refused", "message" => if said.is_empty() { "来财没有收下这张单".into() } else { said } };
        let silent = obj! { "status" => "retry" };
        for due in batch {
            let result = if answer.status == 200 { results.get(&due.id).copied().unwrap_or(&silent) } else { &refused };
            self.settle(&s, due, result)?;
        }
        Ok(true)
    }

    /// Changes the row of an order as it is by now. Whether there is one.
    fn update(&self, id: &JsStr, change: impl FnOnce(&mut Row)) -> Result<bool> {
        let mut storage = self.storage.lock();
        let Ok(s) = self.store(&mut storage) else { return Ok(false) };
        let Some(mut row) = s.row(id)? else { return Ok(false) };
        change(&mut row);
        s.put(&row)?;
        Ok(true)
    }

    /// Whether there may be more to send.
    fn send_picture(&self) -> Result<bool> {
        let found = {
            let mut storage = self.storage.lock();
            let Ok(s) = self.store(&mut storage) else { return Ok(false) };
            if !self.ready(&s)? {
                return Ok(false);
            }
            let mut rows: Vec<Row> = s.rows()?.into_iter().filter(|row| row.has_picture() && row.next_try <= self.now()).collect();
            rows.sort_by_key(|row| row.tries);
            let mut found = None;
            for row in rows {
                let order = s.order(&row.id)?;
                let url = order.as_ref().and_then(|order| picture_urls(order).into_iter().find(|url| row.files.get_js(url).is_none()));
                if let Some((order, url)) = order.zip(url) {
                    found = Some((row, order, url));
                    break;
                }
            }
            found
        };
        let Some((row, order, url)) = found else { return Ok(false) };
        let done = |entry: Obj| {
            self.update(&row.id, |latest| {
                latest.files.set(url.clone(), entry);
                latest.todo = (latest.todo - 1).max(0);
                latest.tries = 0;
                latest.next_try = 0;
                latest.updated_at = self.now();
            })
        };
        let problem = |text: &str| obj! { "problem" => text };
        let later = |latest: &mut Row| {
            latest.tries += 1;
            latest.next_try = self.now() + self.wait(latest.tries);
        };
        let Ok(bytes) = self.attachments.target(&url).and_then(|file| node::read(&file)) else { return done(problem("图片文件不在这台 Mac 上")) };
        if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
            return done(problem("图片太大，来财最多收 20 MB"));
        }
        let sha = node::hex(&Sha256::digest(&bytes));
        let sent = || obj! { "sha" => &sha };
        if items(row.result.get("have_files")).iter().any(|known| is_text(Some(known), &sha)) || row.files.values().any(|file| is_text(file.get("sha"), &sha)) {
            return done(sent());
        }
        {
            let mut storage = self.storage.lock();
            let Ok(s) = self.store(&mut storage) else { return Ok(false) };
            if !self.ready(&s)? {
                return Ok(false);
            }
        }
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.append_pair("order", &row.id.to_utf8()).append_pair("sha", &sha).append_pair("name", &picture_name(&order, &url).to_utf8());
        let headers = vec![("Content-Type", "application/octet-stream".into()), ("Content-Length", bytes.len().to_string())];
        let options = Options { method: "POST", headers, body: Some(&bytes), timeout: Duration::from_secs(60), deadline: Duration::from_secs(180), ..Options::default() };
        let Some(answer) = self.ask(&format!("ots/files?{}", query.finish()), &options) else { return Ok(false) };
        match answer.status {
            0 => self.update(&row.id, later),
            200 => done(sent()),
            // The order is gone there: 404 asks about the whole order again, 410 says that it was deleted.
            404 => self.update(&row.id, |latest| {
                latest.state = "pending".into();
                latest.hash = String::new();
                later(latest);
            }),
            410 => self.update(&row.id, |latest| {
                latest.state = "left".into();
                latest.result = obj! { "status" => "removed" };
            }),
            409 => done(problem("来财里这张单的图片已经放满了")),
            _ => done(problem("来财不收这种图片")),
        }
    }

    fn round(&self) -> Result<()> {
        loop {
            match self.next_orders()? {
                Next::Halt => return Ok(()),
                Next::Again => continue,
                Next::Orders(batch) if self.send_orders(&batch)? => continue,
                Next::Orders(_) | Next::Nothing => {}
            }
            if !self.send_picture()? {
                return Ok(());
            }
        }
    }

    /// The thread that sends: a round when one is due, then the plan for the next.
    fn work(&self) {
        loop {
            let mark = {
                let mut run = self.state();
                run.busy = false;
                loop {
                    let now = Instant::now();
                    if run.mark_soon {
                        break;
                    }
                    run = match run.due {
                        Some(due) if due <= now => break,
                        Some(due) => self.woken.wait_timeout(run, due - now).unwrap_or_else(PoisonError::into_inner).0,
                        None => self.woken.wait(run).unwrap_or_else(PoisonError::into_inner),
                    };
                }
                run.busy = true;
                if !run.mark_soon {
                    run.due = None;
                }
                std::mem::take(&mut run.mark_soon)
            };
            // Whatever goes wrong in one round, the thread is there for the next.
            let work = std::panic::AssertUnwindSafe(|| {
                if mark {
                    Self::quietly(self.mark_if_dirty());
                } else {
                    Self::quietly(self.round());
                    Self::quietly(self.plan());
                }
            });
            let _ = std::panic::catch_unwind(work);
        }
    }

    fn mark_if_dirty(&self) -> Result<()> {
        let mut storage = self.storage.lock();
        let Ok(s) = self.store(&mut storage) else { return Ok(()) };
        if self.state().dirty { self.mark(&s) } else { Ok(()) }
    }

    fn run_in(&self, ms: i64) {
        self.state().due = Some(Instant::now() + Duration::from_millis(ms.max(0) as u64));
        self.woken.notify_all();
    }

    /// After a round: what is left comes when it is due again; with nothing left, a look every few minutes.
    fn plan(&self) -> Result<()> {
        let waiting = {
            let mut storage = self.storage.lock();
            let Ok(s) = self.store(&mut storage) else { return Ok(()) };
            if s.mode()? != "on" {
                return Ok(());
            }
            s.rows()?.iter().filter(|row| row.state == "pending" || row.has_picture()).map(|row| row.next_try).min()
        };
        let mut run = self.state();
        if !run.stopped.is_empty() {
            return Ok(());
        }
        let now = self.now();
        let next = if run.dirty { 0 } else { waiting.unwrap_or(now + self.timing.tick_ms) };
        let ms = (next.max(run.offline_until).max(run.limited_until) - now).min(self.timing.tick_ms).max(self.timing.delay_ms.min(1000));
        let planned = Instant::now() + Duration::from_millis(ms as u64);
        // Asked for during the round, a round comes no later than that.
        run.due = Some(run.due.map_or(planned, |asked| asked.min(planned)));
        Ok(())
    }

    // ---- what the routes ask ----

    /// After a save: only notes which orders changed, what needs the network happens a little later. replaced: all data was
    /// exchanged (an import, the demo data, undoing either).
    pub fn after_save(&self, replaced: bool) {
        let work = || -> Result<()> {
            let mut storage = self.storage.lock();
            let Ok(s) = self.store(&mut storage) else { return Ok(()) };
            let mut mode = s.mode()?;
            if mode.is_empty() {
                return Ok(());
            }
            if replaced {
                if mode == "on" {
                    s.set_mode("paused")?;
                    mode = "paused".into();
                }
                transaction(s.0, || self.mark_old(&s))?;
            }
            let hold = {
                let mut run = self.state();
                run.dirty = true;
                run.mark_soon = true;
                (mode == "on" && run.stopped.is_empty()).then(|| run.offline_until.max(run.limited_until))
            };
            match hold {
                Some(until) => self.run_in(self.timing.delay_ms.max(until - self.now())),
                None => self.woken.notify_all(),
            }
            Ok(())
        };
        Self::quietly(work());
    }

    pub fn before_restore(&self, storage: &mut Storage) -> Option<Kept> {
        let s = self.store(storage).ok()?;
        Self::quietly(s.mode().and_then(|mode| Ok(Kept { mode, rows: s.rows()? })))
    }

    /// The rows from before the restore count; those of the backup only fill in what is missing. Then it waits to be turned on.
    pub fn after_restore(&self, storage: &mut Storage, kept: Option<&Kept>) {
        let Ok(s) = self.store(storage) else { return };
        let work = || -> Result<()> {
            let mode = match kept {
                Some(kept) if !kept.mode.is_empty() => kept.mode.clone(),
                _ => s.mode()?,
            };
            if mode.is_empty() {
                return Ok(());
            }
            s.set_mode(if mode == "off" { "off" } else { "paused" })?;
            transaction(s.0, || {
                kept.iter().flat_map(|kept| &kept.rows).try_for_each(|row| s.put(row))?;
                self.mark_old(&s)
            })?;
            self.state().dirty = true;
            Ok(())
        };
        Self::quietly(work());
    }

    pub fn set_on(&self, on: bool) -> Result<Obj> {
        let mut storage = self.storage.lock();
        let s = self.store(&mut storage)?;
        let mode = s.mode()?;
        if on {
            if mode.is_empty() {
                transaction(s.0, || self.mark_old(&s))?;
            }
            s.set_mode("on")?;
            {
                let mut run = self.state();
                run.stopped = "";
                run.dirty = true;
            }
            self.run_in(0);
        } else if !mode.is_empty() {
            s.set_mode("off")?;
        }
        self.status_of(&s)
    }

    /// Of one order, or of everything when `order` is empty.
    pub fn status(&self, order: &str) -> Result<Obj> {
        let mut storage = self.storage.lock();
        let s = self.store(&mut storage)?;
        if order.is_empty() {
            return self.status_of(&s);
        }
        let row = s.row(&order.into())?.map(|row| {
            let mut view = row.view();
            view.set("status", field(&row.result, "status"));
            view.set("waiting", row.is_waiting());
            view
        });
        Ok(obj! { "ok" => true, "mode" => Self::shown_mode(&s)?, "order" => row })
    }

    fn shown_mode(s: &Store) -> Result<String> {
        Ok(Some(s.mode()?).filter(|mode| !mode.is_empty()).unwrap_or_else(|| "off".into()))
    }

    fn status_of(&self, s: &Store) -> Result<Obj> {
        let mode = Self::shown_mode(s)?;
        if self.state().dirty && !s.mode()?.is_empty() {
            self.mark(s)?;
        }
        let rows = s.rows()?;
        let count = |test: &dyn Fn(&Row) -> bool| rows.iter().filter(|row| test(row)).count();
        let views = |test: &dyn Fn(&Row) -> bool| rows.iter().filter(|row| test(row)).map(|row| row.view().into()).collect::<Vec<Value>>();
        let run = self.state();
        let problem = if run.stopped.is_empty() && run.offline_tries > 0 { "offline" } else { run.stopped };
        let moves = |row: &Row| row.state == "pending" || (row.state == "sent" && row.todo > 0);
        Ok(obj! {
            "ok" => true,
            "mode" => &mode,
            "problem" => problem,
            "sent" => count(&|row| row.state == "sent" && row.todo == 0),
            "waiting" => count(&Row::is_waiting),
            "moving" => mode == "on" && run.stopped.is_empty() && rows.iter().any(moves),
            "asks" => views(&|row| ["needs-answer", "refused"].contains(&row.state.as_str())),
            "deleted" => views(&|row| row.state == "left" && row.result_is("ots_deleted")),
            "pictures" => views(&|row| row.state != "left" && !row.problems().is_empty()),
        })
    }

    /// A person's answer to what 来财 asked. choice: `customer` (which one it is), `create` (another order), `same` (the very same,
    /// not sent), `ots` / `laicai` (they differ: which side counts). Conflicts marked `locked` (an amount 来财 has payments for,
    /// say) cannot be changed from here: there 来财 counts in either case. `lai_seen`: the values the person saw; when they
    /// change again in 来财, it asks again.
    pub fn answer(&self, body: &Obj) -> Result<Obj> {
        let mut storage = self.storage.lock();
        let s = self.store(&mut storage)?;
        let choice = body.get("choice").and_then(Value::as_str).map(|choice| choice.to_string()).unwrap_or_default();
        let row = s.row(&body.get("id").filter(|id| **id != Value::Null).map(Value::to_js_string).unwrap_or_default())?;
        let changed = || http_error(409, "这张单的情况变了，请再看一下");
        let row = row.ok_or_else(changed)?;
        let asked = if row.state == "needs-answer" { row.result.get("status").and_then(Value::as_str).map(|asked| asked.to_string()).unwrap_or_default() } else { String::new() };
        let (locked, open): (Vec<&Value>, Vec<&Value>) = items(row.result.get("conflicts")).iter().partition(|item| item.get("locked").truthy());
        let fields = |items: &[&Value]| items.iter().map(|item| item.get("field").cloned().into()).collect::<Vec<Value>>();
        let given = match (asked.as_str(), choice.as_str()) {
            ("possible_duplicate", "same") => None,
            (_, "same") if row.same_number() => None,
            ("customer_choice", "customer") => {
                let id = body.get("customerId");
                let mut offered = items(row.result.get("candidates")).iter();
                if !offered.any(|item| item.get("id") == id && is_text(item.get("where"), "live")) {
                    return Err(changed());
                }
                let mut pick = Obj::new();
                id.into_iter().for_each(|id| pick.set("customer_id", id));
                Some(obj! { "pick" => pick })
            }
            ("possible_duplicate", "create") => Some(obj! { "create_anyway" => true }),
            ("conflict", "ots") if !open.is_empty() => {
                let mut seen = Obj::new();
                for item in &open {
                    if let Some(value) = item.get("lai") {
                        seen.set(item.get("field").map_or_else(|| "undefined".into(), Value::to_js_string), value);
                    }
                }
                let mut given = obj! { "use_ots" => fields(&open), "lai_seen" => seen };
                if !locked.is_empty() {
                    given.set("keep_lai", fields(&locked));
                }
                Some(given)
            }
            ("conflict", "laicai") => Some(obj! { "keep_lai" => fields(&items(row.result.get("conflicts")).iter().collect::<Vec<_>>()) }),
            _ => return Err(changed()),
        };
        let updated_at = self.now();
        s.put(&match given {
            None => Row { state: "old".into(), result: obj! { "status" => "same_order" }, answer: Obj::new(), updated_at, ..row },
            Some(given) => {
                let mut answer = row.answer.clone();
                given.iter().for_each(|(name, value)| answer.set(name, value));
                Row { state: "pending".into(), answer, tries: 0, next_try: 0, updated_at, ..row }
            }
        })?;
        self.run_in(0);
        self.status_of(&s)
    }

    /// With an id: this order once more, and its pictures that did not go through. Without: no more waiting for the network.
    pub fn retry(&self, body: &Obj) -> Result<Obj> {
        let mut storage = self.storage.lock();
        let s = self.store(&mut storage)?;
        {
            let mut run = self.state();
            run.offline_until = 0;
            if run.stopped == "not_admin" {
                run.stopped = "";
            }
        }
        if let Some(id) = body.get("id").or_none() {
            let row = s.row(&id.to_js_string())?.filter(|row| row.state != "old" && row.state != "left");
            let row = row.ok_or_else(|| http_error(409, "这张单现在不用重试"))?;
            let mut files = Obj::new();
            row.files.iter().filter(|(_, file)| !file.get("problem").truthy()).for_each(|(url, file)| files.set(url, file));
            s.put(&Row { files, state: "pending".into(), answer: Obj::new(), tries: 0, next_try: 0, updated_at: self.now(), ..row })?;
            self.state().dirty = true;
        }
        self.run_in(0);
        self.status_of(&s)
    }

    /// Compares without writing anything: the formal orders of the last 60 days. Works while the sync is off, too.
    pub fn trial(&self) -> Result<Obj> {
        let was_stopped = !self.state().stopped.is_empty();
        let from = local_date_at(self.now() - TRIAL_DAYS * 24 * 60 * MINUTE);
        let mut left = Vec::new();
        {
            let mut storage = self.storage.lock();
            let s = self.store(&mut storage)?;
            for (_, order) in s.orders()?.iter().filter(|(bucket, order)| *bucket == *"orders" && is_formal(order)) {
                let payload = s.payload(order)?;
                let id = field(&payload, "id");
                if *field(&payload, "created_at").to_utf8() >= *from && known_id(&id) {
                    left.push(Due { id, sent: payload.clone(), payload });
                }
            }
        }
        let total = left.len();
        let mut all: Vec<Value> = Vec::new();
        while !left.is_empty() {
            let (batch, rest) = take_batch(left);
            left = rest;
            let Some(answer) = self.ask_orders(&batch, true) else {
                let run = self.state();
                let wait = run.limited_until - self.now();
                return Err(http_error(502, match run.stopped {
                    "login" => "请重新登录".into(),
                    "not_admin" => "来财里这个账号不是系统管理员，传不了".into(),
                    "" if wait > 0 => format!("试得太频繁了，请 {} 分钟后再试", (wait + MINUTE - 1) / MINUTE),
                    "" => "连不上来财，请检查网络后再试".into(),
                    _ => "请先更新 OTS".to_string(),
                }));
            };
            if answer.status != 200 || answer.data.get("results").and_then(Value::as_arr).is_none() {
                let said = text(answer.data.get("message"));
                return Err(http_error(502, if said.is_empty() { "来财没有给出结果，请稍后再试".into() } else { said }));
            }
            let results = results_of(&answer.data);
            let silent = Obj::new();
            all.extend(batch.iter().map(|due| {
                let result = results.get(&due.id).copied().unwrap_or(&silent);
                let status = field(result, "status");
                let of_order = |name: &str| due.payload.get(name).cloned();
                obj! {
                    "id" => &due.id,
                    "num" => of_order("num"),
                    "client" => due.payload.get("customer").and_then(|customer| customer.get("name")).cloned(),
                    "amount" => of_order("amount"),
                    "currency" => of_order("currency"),
                    "status" => if status.is_empty() { "retry".into() } else { status },
                    "customer" => field(result, "customer"),
                    "message" => field(result, "message"),
                    "candidates" => items(result.get("candidates")).to_vec(),
                }
                .into()
            }));
        }
        if was_stopped && self.is_on()? {
            self.run_in(0);
        }
        Ok(obj! { "ok" => true, "days" => TRIAL_DAYS, "total" => total, "items" => all })
    }

    fn is_on(&self) -> Result<bool> {
        let mut storage = self.storage.lock();
        self.store(&mut storage).map_or(Ok(false), |s| Ok(s.mode()? == "on"))
    }

    /// At the start and after a login: goes on in a moment, without waiting any longer.
    pub fn resume(&self) {
        {
            let mut run = self.state();
            run.stopped = "";
            run.offline_until = 0;
        }
        if Self::quietly(self.is_on()) == Some(true) {
            self.run_in(self.timing.delay_ms.min(3000));
        }
    }

    /// Whether a round is under way or about to begin, for a test.
    pub fn is_busy(&self) -> bool {
        let run = self.state();
        run.busy || run.mark_soon || run.due.is_some_and(|due| due <= Instant::now())
    }
}
