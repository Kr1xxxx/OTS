//! What the renewals, costs and tasks share: checking the fields a page sends, dates, and one write transaction
//! (store-fields.js). Messages are for the page, so they are in Chinese.
use crate::db::Db;
use crate::error::{Result, http_error};
use crate::js::{JsStr, Value, date, number};

/// A field of what the page sent: `None` when it is not there.
pub type Field<'a> = Option<&'a Value>;

pub fn fail<T>(message: impl Into<JsStr>) -> Result<T> {
    Err(http_error(400, message))
}

/// Stretches of the characters `test` picks become one blank.
pub fn blank_out(text: &JsStr, test: impl Fn(u16) -> bool) -> JsStr {
    let mut inside = false;
    JsStr::from_units(text.units().filter_map(|unit| {
        let (before, now) = (inside, test(unit));
        inside = now;
        if !now { Some(unit) } else { (!before).then_some(u16::from(b' ')) }
    }))
}

/// Control characters (a pasted newline, a bell) never belong in a one-line label.
fn strip_controls(text: &JsStr) -> JsStr {
    blank_out(text, |unit| unit < 0x20 || unit == 0x7f)
}

/// A short text that may be missing or empty.
pub fn optional(value: Field, name: &str, max: usize) -> Result<JsStr> {
    match value {
        None | Some(Value::Null) => Ok(JsStr::new()),
        Some(Value::Str(text)) if text.len16() <= max => Ok(strip_controls(text).trim()),
        _ => fail(format!("{name}无效")),
    }
}

/// A short text that must say something.
pub fn bounded(value: Field, name: &str, max: usize) -> Result<JsStr> {
    let text = optional(value, name, max)?;
    if text.is_empty() { fail(format!("{name}无效")) } else { Ok(text) }
}

/// Amounts are numbers or plain decimal text: 0x10, 1e3 and the like are not prices.
pub fn decimal(value: Field) -> f64 {
    match value {
        Some(Value::Num(number)) => *number,
        Some(Value::Str(text)) if crate::regex!(r"^\s*\d+(\.\d+)?\s*$").find(&text.to_utf8()).is_some() => number::string_to_number(&text.to_utf8()),
        _ => f64::NAN,
    }
}

/// Rounded to cents.
pub fn cents(amount: f64) -> f64 {
    number::round(amount * 100.0) / 100.0
}

/// The day on this Mac at a moment.
pub fn local_date_at(ms: i64) -> String {
    let at = date::local_fields(ms);
    format!("{}-{:02}-{:02}", at.year, at.month, at.day)
}

pub fn today() -> String {
    local_date_at(date::now_ms())
}

/// The three numbers of `YYYY-MM-DD`.
pub fn date_parts(text: &str) -> (i64, i64, i64) {
    let mut parts = text.split('-').map(|part| part.parse().unwrap_or(0));
    let mut next = || parts.next().unwrap_or(0);
    (next(), next(), next())
}

/// Day 31 in a shorter month is that month's last day; `anchor_day` is the day to aim for when it is not the date's own,
/// 0 when it is.
pub fn add_months(text: &str, months: i64, anchor_day: i64) -> String {
    let (year, month, day) = date_parts(text);
    let index = month - 1 + months;
    let (year, month) = (year + index.div_euclid(12), index.rem_euclid(12) + 1);
    let last_day = date::utc_fields((date::days_from_civil(year, month + 1, 1) - 1) * date::DAY_MS).day;
    let day = if anchor_day != 0 { anchor_day } else { day };
    format!("{year}-{month:02}-{:02}", day.min(last_day))
}

/// Dates outside 2000 … 2100 are typing slips (a year typed as 0202 bills 21,889 times).
pub const MIN_DATE: &str = "2000-01-01";
pub const MAX_DATE: &str = "2100-12-31";

/// `YYYY-MM-DD` by form alone.
pub fn looks_like_date(text: &str) -> bool {
    text.len() == 10 && text.bytes().enumerate().all(|(at, b)| if at == 4 || at == 7 { b == b'-' } else { b.is_ascii_digit() })
}

pub fn valid_date_until(text: &str, max: &str) -> bool {
    if !looks_like_date(text) {
        return false;
    }
    let (year, month, day) = date_parts(text);
    let same = date::iso_string(date::days_from_civil(year, month, day) * date::DAY_MS);
    same.starts_with(text) && text >= MIN_DATE && text <= max
}

pub fn valid_date(text: &str) -> bool {
    valid_date_until(text, MAX_DATE)
}

pub fn iso_date_until(value: Field, name: &str, max: &str) -> Result<String> {
    let text = bounded(value, name, 10)?.to_string();
    if valid_date_until(&text, max) { Ok(text) } else { fail(format!("{name}无效")) }
}

pub fn iso_date(value: Field, name: &str) -> Result<String> {
    iso_date_until(value, name, MAX_DATE)
}

/// A valid date of a row, `""` for anything else.
pub fn stored_date(value: Field) -> String {
    text_of(value).filter(|text| valid_date(text)).unwrap_or_default()
}

/// A text without lone halves of a pair.
pub fn text_of(value: Field) -> Option<String> {
    value.and_then(Value::as_str).and_then(JsStr::as_str).map(String::from)
}

/// `undefined`, `null` or `''`
pub fn is_blank(value: Field) -> bool {
    match value {
        None | Some(Value::Null) => true,
        Some(Value::Str(text)) => text.is_empty(),
        _ => false,
    }
}

/// The ids the page makes, 8 to 64 letters, digits and hyphens.
pub fn valid_id(text: &str, shortest: usize) -> bool {
    (shortest..=64).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Runs one write; anything that goes wrong undoes all of it. SQLite may have ended the transaction itself (disk full): the
/// rollback then fails too, and the first error is the one worth telling.
pub fn transaction<T>(db: &Db, operation: impl FnOnce() -> Result<T>) -> Result<T> {
    db.exec("BEGIN IMMEDIATE")?;
    let result = operation().and_then(|result| db.exec("COMMIT").map(|()| result));
    result.inspect_err(|_| {
        let _ = db.exec("ROLLBACK");
    })
}
