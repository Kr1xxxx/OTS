//! 数据与目标 › 平台费用 / 公司成本 (cost-store.js). Two books share two tables:
//! - cost_items: one line each, with the days it is billed for. per = 'total' (spread evenly over its months: yearly fees,
//!   prepayments) or 'month' (this much every month: wages, rent). The page works out the share of each month.
//! - cost_months: what one kind really came to in one month (ads on the platform; water, power and small things of the company).
//!
//! Only these two tables hold them: orders, customers, renewals, export, import and search do not read them; the hourly
//! SQLite backup carries them along. All amounts are RMB.
use crate::db::Db;
use crate::error::{Error, Result, http_error};
use crate::js::{JsStr, Obj, Value, date, number};
use crate::store_fields::{
    Field, MAX_DATE, MIN_DATE, bounded, date_parts, decimal, fail, is_blank, iso_date, optional, stored_date, text_of, today, transaction, valid_date, valid_id,
};
use crate::{node, obj, text};

struct Book {
    name: &'static str,
    items: &'static [&'static str],
    months: &'static [&'static str],
    pers: &'static [&'static str],
}

const BOOKS: [Book; 2] = [
    Book { name: "platform", items: &["base", "wending", "top"], months: &["ad"], pers: &["total"] },
    Book { name: "company", items: &["salary", "rent", "service", "other"], months: &["utility", "office", "travel", "misc"], pers: &["month", "total"] },
];
const MAX_AMOUNT: f64 = 10_000_000.0;
const MAX_YEARS: i64 = 5;
const MAX_CLICKS: f64 = 10_000_000.0;
/// The most lines in one paste: enough for a table of many years, and one request cannot fill the disk.
const MAX_BATCH: usize = 500;

const SCHEMA: &str = include_str!("sql/costs.sql");
const FIND: &str = "SELECT * FROM cost_items WHERE id = ?";

fn add_years(text: &str, years: i64) -> String {
    let (year, month, day) = date_parts(text);
    let at = date::utc_fields(date::days_from_civil(year + years, month, day) * date::DAY_MS);
    // February 29 in a year without one is that February's last day.
    if at.month == month { format!("{:04}-{month:02}-{day:02}", at.year) } else { format!("{:04}-{month:02}-{:02}", at.year, day - at.day) }
}

/// A number or plain decimal text, more than 0, rounded to cents.
fn money(value: Field, name: &str) -> Result<f64> {
    let cents = number::round(decimal(value) * 100.0);
    if cents > 0.0 && cents <= MAX_AMOUNT * 100.0 { Ok(cents / 100.0) } else { fail(format!("{name}无效")) }
}

/// `YYYY-MM`
fn is_month(text: &str) -> bool {
    text.len() == 7 && crate::regex!(r"^\d{4}-(0[1-9]|1[0-2])$").find(text).is_some()
}

fn month_key(value: Field) -> Result<String> {
    let text = bounded(value, "月份", 7)?.to_string();
    if is_month(&text) && (&MIN_DATE[..7]..=&MAX_DATE[..7]).contains(&text.as_str()) { Ok(text) } else { fail("月份无效") }
}

fn book_of(value: Field) -> Result<&'static Book> {
    find_book(value).ok_or_else(|| http_error(400, "账本无效"))
}

fn find_book(value: Field) -> Option<&'static Book> {
    value.and_then(Value::as_str).and_then(|name| BOOKS.iter().find(|book| *name == book.name))
}

fn kind_of(value: Field, allowed: &[&'static str]) -> Option<&'static str> {
    value.and_then(Value::as_str).and_then(|text| allowed.iter().find(|known| *text == **known)).copied()
}

/// Clicks a month: 0 when nothing is filled in; a whole number, or a text of digits only.
fn click_count(value: Field) -> Result<f64> {
    if is_blank(value) {
        return Ok(0.0);
    }
    let count = match value {
        Some(Value::Num(count)) => *count,
        Some(Value::Str(text)) => match text.trim().as_str() {
            Some(digits) if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) => number::string_to_number(digits),
            _ => f64::NAN,
        },
        _ => f64::NAN,
    };
    if number::is_integer(count) && (0.0..=MAX_CLICKS).contains(&count) { Ok(count) } else { fail("月均点击无效") }
}

struct Item {
    id: String,
    book: &'static str,
    kind: &'static str,
    per: &'static str,
    name: JsStr,
    amount: f64,
    starts_on: String,
    ends_on: String,
    paid_on: String,
    note: JsStr,
    auction_on: String,
    clicks: f64,
}

/// `id`: the field as it came, or nothing for a line that is new in any case.
fn clean_item(input: &Obj, id: Field, book: &'static Book) -> Result<Item> {
    use crate::js::Maybe;
    let id = match id {
        None => node::random_uuid(),
        Some(Value::Str(text)) if text.is_empty() => node::random_uuid(),
        given => bounded(given, "标识", 64)?.to_string(),
    };
    if !valid_id(&id, 8) {
        return fail("标识无效");
    }
    let Some(kind) = kind_of(input.get("kind"), book.items) else { return fail("类型无效") };
    let per = if input.has("per") { kind_of(input.get("per"), book.pers) } else { Some("total").filter(|per| book.pers.contains(per)) };
    let Some(per) = per else { return fail("记法无效") };
    let starts_on = iso_date(input.get("startsOn"), "计费开始")?;
    // A monthly cost may go on without an end: stored as '' (the column is NOT NULL), and the page counts on from the month
    // it starts in. Yearly fees and prepayments need an end.
    let open = per == "month" && is_blank(input.get("endsOn"));
    let ends_on = if open { String::new() } else { iso_date(input.get("endsOn"), "计费结束")? };
    if !open && ends_on < starts_on {
        return fail("计费结束不能早于开始");
    }
    if !open && ends_on >= add_years(&starts_on, MAX_YEARS) {
        return fail(format!("计费周期不能超过 {MAX_YEARS} 年"));
    }
    let day_or_empty = |field: &str, name: &str| if input.get(field).truthy() { iso_date(input.get(field), name) } else { Ok(String::new()) };
    let paid_on = day_or_empty("paidOn", "付款日")?;
    // The top places have two more fields that may stay empty: the day of the next auction and the clicks a month.
    let top = book.name == "platform" && kind == "top";
    let auction_on = if top { day_or_empty("auctionOn", "竞拍日")? } else { String::new() };
    Ok(Item {
        id,
        book: book.name,
        kind,
        per,
        name: bounded(input.get("name"), "名称", 60)?,
        amount: money(input.get("amount"), "金额")?,
        starts_on,
        ends_on,
        paid_on,
        note: optional(input.get("note"), "备注", 200)?,
        auction_on,
        clicks: if top { click_count(input.get("clicks"))? } else { 0.0 },
    })
}

/// Rows are checked when saved, but a restored backup brings its own: looked at again, and a broken one does not reach the page.
fn from_row(row: &Obj) -> Option<Obj> {
    let book = find_book(row.get("book"))?;
    let kind = kind_of(row.get("kind"), book.items)?;
    let per = kind_of(row.get("per"), book.pers)?;
    let (starts_on, ends_on) = (text_of(row.get("starts_on"))?, text_of(row.get("ends_on"))?);
    let open = per == "month" && ends_on.is_empty();
    if !valid_date(&starts_on) || (!open && (!valid_date(&ends_on) || ends_on < starts_on)) {
        return None;
    }
    let amount = row.get("amount")?.as_num().filter(|amount| amount.is_finite() && *amount > 0.0)?;
    let name = row.get("name")?.as_str().filter(|name| !name.is_empty())?;
    let clicks = row.get("clicks").and_then(Value::as_num).filter(|clicks| number::is_integer(*clicks) && *clicks > 0.0 && *clicks <= MAX_CLICKS);
    Some(obj! {
        "id" => row.get("id"),
        "book" => book.name,
        "kind" => kind,
        "per" => per,
        "name" => name,
        "amount" => amount,
        "startsOn" => starts_on,
        "endsOn" => ends_on,
        "paidOn" => stored_date(row.get("paid_on")),
        "note" => row.get("note").and_then(Value::as_str).cloned().unwrap_or_default(),
        "auctionOn" => stored_date(row.get("auction_on")),
        "clicks" => clicks.unwrap_or(0.0),
        "createdAt" => row.get("created_at"),
        "updatedAt" => row.get("updated_at"),
    })
}

/// The first version was called 阿里费用 and had tables of its own; what they hold moves over when an old database (or an old
/// backup) is opened.
fn move_from_first_version(db: &Db) -> Result<()> {
    if db.has_table("alibaba_costs")? {
        db.exec(
            "INSERT OR IGNORE INTO cost_items(id, book, kind, per, name, amount, starts_on, ends_on, paid_on, note, created_at, updated_at)
          SELECT id, 'platform', kind, 'total', name, amount, starts_on, ends_on, paid_on, note, created_at, updated_at FROM alibaba_costs WHERE amount > 0",
        )?;
        db.exec("DROP TABLE alibaba_costs")?;
    }
    if db.has_table("alibaba_ad_months")? {
        db.exec(
            "INSERT OR IGNORE INTO cost_months(book, kind, month, amount, updated_at)
          SELECT 'platform', 'ad', month, amount, updated_at FROM alibaba_ad_months WHERE amount > 0",
        )?;
        db.exec("DROP TABLE alibaba_ad_months")?;
    }
    Ok(())
}

pub struct Costs<'a> {
    db: &'a Db,
}

fn conflict<T>(row: &Obj) -> Result<T> {
    Err(http_error(409, "这一笔在别处改过").details(obj! { "current" => from_row(row) }))
}

impl<'a> Costs<'a> {
    /// Makes the tables and brings older ones up to date. Once per open database.
    pub fn prepare(db: &Db) -> Result<()> {
        db.exec(SCHEMA)?;
        if db.has_table("alibaba_costs")? || db.has_table("alibaba_ad_months")? {
            transaction(db, || move_from_first_version(db))?;
        }
        db.add_missing_columns("cost_items", &[("auction_on", "TEXT NOT NULL DEFAULT ''"), ("clicks", "INTEGER NOT NULL DEFAULT 0")])?;
        // 问鼎 has a kind of its own since 2026-12-11; before, it was a base fee with the word in its name.
        db.run("UPDATE cost_items SET kind = 'wending' WHERE book = 'platform' AND kind = 'base' AND name LIKE '%问鼎%'", &[])?;
        Ok(())
    }

    /// The database has to be prepared.
    pub fn new(db: &'a Db) -> Self {
        Costs { db }
    }

    fn item(&self, id: &str) -> Result<Value> {
        Ok(self.db.get(FIND, &[id.into()])?.and_then(|row| from_row(&row)).into())
    }

    /// Each write gets a time later than any stored one, so an edit made in another window is always noticed.
    fn next_stamp(&self) -> Result<String> {
        let last = self.db.get("SELECT MAX(updated_at) AS at FROM cost_items", &[])?;
        let last = last.and_then(|row| text_of(row.get("at"))).map_or(0, |at| date::parse_or_zero(&at));
        Ok(date::iso_string(date::now_ms().max(last + 1)))
    }

    fn put(&self, item: &Item, created_at: &str, updated_at: &str) -> Result<()> {
        self.db.run(
            "
    INSERT INTO cost_items(id, book, kind, per, name, amount, starts_on, ends_on, paid_on, note, auction_on, clicks, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, per = excluded.per, name = excluded.name, amount = excluded.amount, starts_on = excluded.starts_on,
      ends_on = excluded.ends_on, paid_on = excluded.paid_on, note = excluded.note, auction_on = excluded.auction_on, clicks = excluded.clicks, updated_at = excluded.updated_at
  ",
            &[
                (&item.id).into(),
                item.book.into(),
                item.kind.into(),
                item.per.into(),
                (&item.name).into(),
                item.amount.into(),
                (&item.starts_on).into(),
                (&item.ends_on).into(),
                (&item.paid_on).into(),
                (&item.note).into(),
                (&item.auction_on).into(),
                item.clicks.into(),
                created_at.into(),
                updated_at.into(),
            ],
        )?;
        Ok(())
    }

    /// `{ platform:{ ad:{ '2026-01':1200 } }, company:{ utility:{…}, … } }`, every kind of every book, `{}` when empty.
    fn months(&self) -> Result<Obj> {
        let rows = self.db.all("SELECT book, kind, month, amount FROM cost_months ORDER BY month", &[])?;
        let kinds = |book: &Book| -> Obj {
            let amounts = |kind: &str| -> Obj {
                let own = rows.iter().filter(|row| text_of(row.get("book")).as_deref() == Some(book.name) && text_of(row.get("kind")).as_deref() == Some(kind));
                own.filter_map(|row| {
                    let month = text_of(row.get("month")).filter(|month| is_month(month))?;
                    let amount = row.get("amount")?.as_num().filter(|amount| amount.is_finite() && *amount > 0.0)?;
                    Some((month, amount))
                })
                .collect()
            };
            book.months.iter().map(|kind| (*kind, amounts(kind))).collect()
        };
        Ok(BOOKS.iter().map(|book| (book.name, kinds(book))).collect())
    }

    pub fn list(&self) -> Result<Obj> {
        let rows = self.db.all("SELECT * FROM cost_items ORDER BY starts_on, created_at, id", &[])?;
        let items: Vec<Value> = rows.iter().filter_map(from_row).map(Value::Obj).collect();
        Ok(obj! { "ok" => true, "items" => items, "months" => self.months()? })
    }

    /// input: { book, item, baseUpdatedAt?, restore? }. baseUpdatedAt: the version the page edited. restore: undo of a delete.
    pub fn save(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let book = book_of(input.get("book"))?;
            let Some(Value::Obj(given)) = input.get("item") else { return fail("费用内容无效") };
            let item = clean_item(given, given.get("id"), book)?;
            let previous = self.db.get(FIND, &[(&item.id).into()])?;
            let restore = input.get("restore") == Some(&Value::Bool(true));
            let base = input.get("baseUpdatedAt").filter(|base| base.as_str().is_some());
            match &previous {
                Some(row) if row.get("book") != Some(&item.book.into()) => return Err(http_error(409, "这一笔不在这本账里")),
                Some(row) if restore || (base.is_some() && row.get("updated_at") != base) => return conflict(row),
                None if base.is_some() && !restore => return Err(http_error(404, "这一笔已在别处删除")),
                _ => {}
            }
            let now = self.next_stamp()?;
            let restored_at = text_of(given.get("createdAt")).filter(|at| restore && date::parse(at).is_some());
            let created_at = previous.and_then(|row| text_of(row.get("created_at"))).filter(|at| !at.is_empty()).or(restored_at);
            self.put(&item, created_at.as_ref().unwrap_or(&now), &now)?;
            Ok(obj! { "ok" => true, "item" => self.item(&item.id)? })
        })
    }

    /// Several lines of a pasted table, all new: input = { book, items:[…] }. One wrong line and none is stored; the message
    /// says which one it was.
    pub fn save_many(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let book = book_of(input.get("book"))?;
            let entries = input.get("items").and_then(Value::as_arr).unwrap_or_default();
            if entries.is_empty() {
                return fail("没有要记的");
            }
            if entries.len() > MAX_BATCH {
                return fail(format!("一次最多记 {MAX_BATCH} 笔"));
            }
            let mut items = Vec::new();
            for (index, entry) in entries.iter().enumerate() {
                let item = match entry {
                    Value::Obj(entry) => clean_item(entry, None, book),
                    _ => fail("费用内容无效"),
                };
                items.push(item.map_err(|error| {
                    let message = text!["第 ", (index + 1).to_string(), " 笔：", error.message];
                    Error { message, ..error }.details(obj! { "index" => index })
                })?);
            }
            let now = self.next_stamp()?;
            for item in &items {
                self.put(item, &now, &now)?;
            }
            let stored = items.iter().map(|item| self.item(&item.id)).collect::<Result<Vec<Value>>>()?;
            Ok(obj! { "ok" => true, "items" => stored })
        })
    }

    pub fn remove(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let id = bounded(input.get("id"), "标识", 64)?;
            let Some(row) = self.db.get(FIND, &[(&id).into()])? else { return Err(http_error(404, "这一笔不存在")) };
            let Some(base) = input.get("baseUpdatedAt").filter(|base| base.as_str().is_some()) else {
                return Err(http_error(428, "请刷新后再删除"));
            };
            if row.get("updated_at") != Some(base) {
                return conflict(&row);
            }
            self.db.run("DELETE FROM cost_items WHERE id = ?", &[(&id).into()])?;
            Ok(obj! { "ok" => true, "deleted" => 1, "item" => from_row(&row) })
        })
    }

    /// What one kind came to in one month; no amount or 0 takes the month out. Months after the current one have not happened
    /// yet and are refused. base: the number the page saw when it opened the field (0 for none). When the stored one is
    /// another, a second window was faster: 409 with the number as it is now, nothing overwritten.
    pub fn set_month(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let book = book_of(input.get("book"))?;
            let Some(kind) = kind_of(input.get("kind"), book.months) else { return fail("类型无效") };
            let month = month_key(input.get("month"))?;
            if *month > today()[..7] {
                return fail("还没到这个月");
            }
            let key = [book.name.into(), kind.into(), (&month).into()];
            if let Some(base) = input.get("base") {
                let Some(base) = base.as_num().filter(|base| base.is_finite() && *base >= 0.0) else { return fail("原来的数无效") };
                let row = self.db.get("SELECT amount FROM cost_months WHERE book = ? AND kind = ? AND month = ?", &key)?;
                let stored = row.and_then(|row| row.get("amount").and_then(Value::as_num)).unwrap_or(0.0);
                if number::round(stored * 100.0) != number::round(base * 100.0) {
                    return Err(http_error(409, "这个月在别处改过").details(obj! { "current" => stored, "months" => self.months()? }));
                }
            }
            let amount = input.get("amount");
            if is_blank(amount) || amount == Some(&Value::Num(0.0)) || amount == Some(&"0".into()) {
                self.db.run("DELETE FROM cost_months WHERE book = ? AND kind = ? AND month = ?", &key)?;
            } else {
                let sql = "INSERT INTO cost_months(book, kind, month, amount, updated_at) VALUES(?, ?, ?, ?, ?)
          ON CONFLICT(book, kind, month) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at";
                let [book, kind, month] = key;
                self.db.run(sql, &[book, kind, month, money(amount, "金额")?.into(), (&date::now_iso()).into()])?;
            }
            Ok(obj! { "ok" => true, "months" => self.months()? })
        })
    }
}
