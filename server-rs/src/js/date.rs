//! Dates the way `Date` counts them: milliseconds since 1970 in UTC, and the time zone of this Mac for local fields.
use super::number;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

pub const DAY_MS: i64 = 86_400_000;

/// `Date.now()`. The only place that reads the clock: OTS_TEST_CLOCK_OFFSET moves it (scripts/helpers/shift-clock.js).
pub fn now_ms() -> i64 {
    static OFFSET: OnceLock<i64> = OnceLock::new();
    let offset = *OFFSET.get_or_init(|| {
        let set = std::env::var("OTS_TEST_CLOCK_OFFSET").unwrap_or_default();
        let offset = number::string_to_number(&set);
        if offset.is_finite() { offset as i64 } else { 0 }
    });
    let since = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    since.as_millis() as i64 + offset
}

/// Days since 1970-01-01 of a date in the Gregorian calendar; months and days may run over, as in `new Date(y, m, d)`.
pub fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = year + (month - 1).div_euclid(12);
    let month = (month - 1).rem_euclid(12) + 1;
    // Years start in March, so that the leap day is the last day of one.
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    era * 146_097 + year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year - 719_468
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fields {
    pub year: i64,
    /// 1 to 12
    pub month: i64,
    pub day: i64,
    pub hour: i64,
    pub minute: i64,
    pub second: i64,
    pub ms: i64,
    /// 0 is Sunday
    pub weekday: i64,
}

/// The fields of a time in UTC (`getUTC…`).
pub fn utc_fields(ms: i64) -> Fields {
    let days = ms.div_euclid(DAY_MS);
    let rest = ms.rem_euclid(DAY_MS);
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let month = if shifted_month < 10 { shifted_month + 3 } else { shifted_month - 9 };
    Fields {
        year: year_of_era + era * 400 + i64::from(month <= 2),
        month,
        day: day_of_year - (153 * shifted_month + 2) / 5 + 1,
        hour: rest / 3_600_000,
        minute: rest / 60_000 % 60,
        second: rest / 1000 % 60,
        ms: rest % 1000,
        weekday: (days + 4).rem_euclid(7),
    }
}

/// How far local time is ahead of UTC at a moment.
fn local_offset_ms(ms: i64) -> i64 {
    let seconds = ms.div_euclid(1000) as libc::time_t;
    let mut fields: libc::tm = unsafe { std::mem::zeroed() };
    // Safe: both pointers are to values of this function, and localtime_r writes nothing else.
    if unsafe { libc::localtime_r(&seconds, &mut fields) }.is_null() { 0 } else { fields.tm_gmtoff as i64 * 1000 }
}

/// The fields of a time on this Mac (`getFullYear()` and the rest).
pub fn local_fields(ms: i64) -> Fields {
    utc_fields(ms + local_offset_ms(ms))
}

/// `new Date(year, month - 1, day, hour, minute, second)`. An hour that comes twice is the first of the two; one that the
/// change to summer time skips is read as if the change had not happened yet. The years 0 to 99 are those of the 20th century.
pub fn local_time(year: i64, month: i64, day: i64, hour: i64, minute: i64, second: i64) -> i64 {
    let year = if (0..100).contains(&year) { 1900 + year } else { year };
    local_from_wall(days_from_civil(year, month, day) * DAY_MS + (hour * 3600 + minute * 60 + second) * 1000)
}

/// The moment at which the clock on the wall shows these milliseconds since 1970.
fn local_from_wall(wall: i64) -> i64 {
    let before = local_offset_ms(wall - DAY_MS);
    let after = local_offset_ms(wall + DAY_MS);
    let (first, second) = (wall - before, wall - after);
    if local_offset_ms(first) != before && local_offset_ms(second) == after { second } else { first }
}

/// `new Date(ms).toISOString()`
pub fn iso_string(ms: i64) -> String {
    let Fields { year, month, day, hour, minute, second, ms, .. } = utc_fields(ms);
    let year = match year {
        0..=9999 => format!("{year:04}"),
        _ => format!("{}{:06}", if year < 0 { '-' } else { '+' }, year.abs()),
    };
    format!("{year}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z")
}

/// `new Date().toISOString()`
pub fn now_iso() -> String {
    iso_string(now_ms())
}

/// `Date.parse(text)` for the forms the app writes: `2026-12-28`, with or without a time behind `T` or a blank, with or
/// without a zone. A date alone is UTC, a time without a zone is local. The 30th of February is a day in March, as in
/// JavaScript. The free forms V8 also takes (`Dec 28, 2026`) are not read.
pub fn parse(text: &str) -> Option<i64> {
    let form = r"^(\d{4}|[+-]\d{6})(?:-(\d\d)(?:-(\d\d))?)?(?:([T ])(\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(Z|[+-]\d\d:\d\d)?)?$";
    let found = crate::regex!(form).find(text)?;
    let part = |index: usize| found.group(index).map(|range| &text[range]);
    let number = |index: usize, missing: i64| part(index).map_or(Some(missing), |digits| digits.parse().ok());
    let (year, month, day) = (number(1, 0)?, number(2, 1)?, number(3, 1)?);
    let (hour, minute, second) = (number(5, 0)?, number(6, 0)?, number(7, 0)?);
    let thousandths: String = part(8).unwrap_or("").chars().chain("000".chars()).take(3).collect();
    let ms: i64 = thousandths.parse().ok()?;
    let midnight = hour == 24 && minute == 0 && second == 0 && ms == 0;
    if part(1) == Some("-000000") || !(1..=12).contains(&month) || !(1..=31).contains(&day) || !(hour < 24 || midnight) || minute > 59 || second > 59 {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let wall = days * DAY_MS + (hour * 3600 + minute * 60 + second) * 1000 + ms;
    let at = match (part(4), part(9)) {
        (None, _) | (_, Some("Z")) => wall,
        (_, Some(zone)) => {
            let (hours, minutes) = (zone[1..3].parse::<i64>().ok()?, zone[4..].parse::<i64>().ok()?);
            if hours > 23 || minutes > 59 {
                return None;
            }
            let ahead = (hours * 60 + minutes) * 60_000;
            if zone.starts_with('-') { wall + ahead } else { wall - ahead }
        }
        (_, None) => local_from_wall(wall),
    };
    (at.abs() <= 8_640_000_000_000_000).then_some(at)
}

/// `Date.parse(text) || 0`
pub fn parse_or_zero(text: &str) -> i64 {
    parse(text).unwrap_or(0)
}
