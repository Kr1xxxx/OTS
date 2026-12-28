//! Exchange rates from the outside (ecb-rates.js, usd-cny-rate.js, try-cny-rate.js).
//!
//! The whole history of the European Central Bank for amounts in other currencies than USD, and today's dollar and lira in
//! RMB as Chinese banks buy them: the lower 现汇买入价 of 中国银行 and 工商银行 for the dollar (the owner's rule: what selling
//! dollars brings at least), 中国银行 for the lira, the European Central Bank's middle rate when it fails. Each answer is kept in
//! the data folder and asked for again at most once a day; an old one is handed out at once while a new one is fetched.
use crate::error::{Error, Result};
use crate::file_store::{atomic_write, read_json};
use crate::js::number::{number_to_string, round, string_to_number};
use crate::js::{JsStr, Maybe, Obj, Value, date, json};
use crate::outbound::{self, Options};
use crate::{node, obj, regex};
use std::sync::{Arc, Condvar, Mutex, PoisonError};

const HOUR_MS: i64 = 3_600_000;
const EARLY_RETRY_MS: i64 = 6 * HOUR_MS;

/// Fetches the bytes at an address.
pub type Fetch = Arc<dyn Fn(&str, &Options) -> std::result::Result<Vec<u8>, JsStr> + Send + Sync>;

/// The real thing, or the answer that there is none: TRADE_RATES_OFFLINE=1 is set by the tests, so that no page of a test
/// ever gets a real rate and saves it into the test data.
pub fn fetch_from_env() -> Fetch {
    if std::env::var("TRADE_RATES_OFFLINE").as_deref() == Ok("1") {
        return Arc::new(|_, _| Err("exchange-rate requests are off (TRADE_RATES_OFFLINE)".into()));
    }
    Arc::new(|url, options| outbound::request_text(url, options).map_err(|failure| failure.message))
}

/// Work that several may want at once and that is done once: whoever comes while it runs waits for the same result.
#[derive(Default)]
struct Shared {
    running: Mutex<Option<Arc<Flight>>>,
}

#[derive(Default)]
struct Flight {
    result: Mutex<Option<Result<Obj>>>,
    done: Condvar,
}

impl Shared {
    fn run(&self, work: impl FnOnce() -> Result<Obj>) -> Result<Obj> {
        let (flight, mine) = {
            let mut running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
            match &*running {
                Some(flight) => (flight.clone(), false),
                None => (running.insert(Arc::default()).clone(), true),
            }
        };
        if mine {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)).unwrap_or_else(|_| Err(Error::new("internal server error")));
            *self.running.lock().unwrap_or_else(PoisonError::into_inner) = None;
            *flight.result.lock().unwrap_or_else(PoisonError::into_inner) = Some(result.clone());
            flight.done.notify_all();
            return result;
        }
        let result = flight.result.lock().unwrap_or_else(PoisonError::into_inner);
        let result = flight.done.wait_while(result, |result| result.is_none()).unwrap_or_else(PoisonError::into_inner);
        result.clone().unwrap_or_else(|| Err(Error::new("internal server error")))
    }
}

fn cached(file: &str) -> Option<Value> {
    if node::exists(file) { read_json(file).ok() } else { None }
}

/// The cached answer once more, marked as such.
fn from_cache(cached: &Value, stale: bool) -> Obj {
    let mut answer = cached.as_obj().cloned().unwrap_or_default();
    answer.set("cached", true);
    if stale {
        answer.set("stale", true);
    }
    answer
}

// ---- European Central Bank ----

pub fn parse_ecb_history(xml: &str) -> Vec<Value> {
    const SUPPORTED: [&str; 6] = ["USD", "EUR", "GBP", "CNY", "AUD", "CAD"];
    let mut rows: Vec<(&str, Obj)> = Vec::new();
    for day in regex!(r#"<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]>([\s\S]*?)<\/Cube>"#).find_iter(xml) {
        let mut rates = obj! { "EUR" => 1 };
        for rate in regex!(r#"<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"]([0-9.]+)['"]\s*\/?\s*>"#).find_iter(&xml[day.group(2).unwrap_or_default()]) {
            let part = |index: usize| &xml[day.group(2).unwrap_or_default()][rate.group(index).unwrap_or_default()];
            let value = string_to_number(part(2));
            if SUPPORTED.contains(&part(1)) && value.is_finite() && value > 0.0 {
                rates.set(part(1), value);
            }
        }
        if rates.has("USD") {
            rows.push((&xml[day.group(1).unwrap_or_default()], rates));
        }
    }
    rows.sort_by(|a, b| b.0.cmp(a.0));
    rows.into_iter().map(|(date, rates)| obj! { "date" => date, "rates" => rates }.into()).collect()
}

pub struct EcbRates {
    cache_file: String,
    fetch: Fetch,
    refreshing: Shared,
}

impl EcbRates {
    pub fn new(cache_file: String, fetch: Fetch) -> Arc<EcbRates> {
        Arc::new(EcbRates { cache_file, fetch, refreshing: Shared::default() })
    }

    /// One download at a time, however many windows ask.
    fn refresh(&self) -> Result<Obj> {
        self.refreshing.run(|| {
            let options = Options { headers: vec![("User-Agent", "TradeOrderSystem".into())], ..Options::default() };
            let xml = (self.fetch)("https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist.xml", &options).map_err(Error::new)?;
            let rates = parse_ecb_history(&String::from_utf8_lossy(&xml));
            if rates.is_empty() {
                return Err(Error::new("ECB 未返回历史汇率"));
            }
            let payload = obj! { "source" => "European Central Bank", "updatedAt" => date::now_iso(), "rates" => rates };
            atomic_write(&self.cache_file, json::stringify_obj(&payload).as_bytes())?;
            Ok(payload)
        })
    }

    pub fn query(self: &Arc<Self>) -> Result<Obj> {
        let cached = cached(&self.cache_file).filter(|cached| cached.get("rates").and_then(Value::as_arr).is_some_and(|rates| !rates.is_empty()));
        let Some(cached) = cached else { return self.refresh() };
        let updated = cached.get("updatedAt").or_none();
        let age = updated.map_or(Some(i64::MAX), |at| date::parse(&at.to_js_string().to_utf8()).map(|at| date::now_ms() - at));
        if age.is_some_and(|age| age < 24 * HOUR_MS) {
            return Ok(from_cache(&cached, false));
        }
        // The history only gains a day or two: hand out the old one now, fetch the new one meanwhile.
        let mine = self.clone();
        std::thread::spawn(move || mine.refresh());
        Ok(from_cache(&cached, true))
    }
}

// ---- the banks ----

pub struct Quote {
    pub rate: f64,
    pub published_at: String,
}

/// What a currency can be worth. A number outside is a misread cell: a price per 1 instead of per 100, the wrong row.
type Plausible = fn(f64) -> bool;

fn plausible_usd(rate: f64) -> bool {
    (5.0..=9.0).contains(&rate)
}

/// One lira has been worth between about 0.1 and 1.5 RMB in the last fifteen years.
fn plausible_try(rate: f64) -> bool {
    (0.005..=3.0).contains(&rate)
}

fn four_places(rate: f64) -> f64 {
    round(rate * 10000.0) / 10000.0
}

fn cell_text(html: &str) -> String {
    let text = regex!(r"<[^>]*>").replace_all(html, "");
    let text = regex!("&nbsp;|&#160;", "i").replace_all(&text, " ");
    let text = regex!("&amp;", "i").replace_all(&text, "&");
    text.chars().filter(|c| !crate::js::is_js_space(*c)).collect()
}

fn table_rows(html: &str) -> Vec<Vec<String>> {
    let rows = regex!(r"<tr\b[^>]*>([\s\S]*?)<\/tr>", "i").find_iter(html).map(|row| {
        let row = &html[row.group(1).unwrap_or_default()];
        let cells = regex!(r"<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>", "i").find_iter(row);
        cells.map(|cell| cell_text(&row[cell.group(1).unwrap_or_default()])).collect::<Vec<_>>()
    });
    rows.filter(|cells| !cells.is_empty()).collect()
}

/// `2026.11.16 10:30:00`, `2026-11-16 10:30:00`, `2026/11/16` → `2026-11-16 10:30`, or the date alone.
pub fn normalize_published_at(text: &str) -> String {
    let Some(date) = regex!(r"(\d{4})[.\-/年](\d{1,2})[.\-/月](\d{1,2})").find(text) else { return String::new() };
    let part = |index: usize| &text[date.group(index).unwrap_or_default()];
    let day = format!("{}-{:0>2}-{:0>2}", part(1), part(2), part(3));
    let rest = &text[date.end()..];
    match regex!(r"(\d{1,2}):(\d{2})").find(rest) {
        Some(time) => format!("{day} {:0>2}:{}", &rest[time.group(1).unwrap_or_default()], &rest[time.group(2).unwrap_or_default()]),
        None => day,
    }
}

/// 中国银行外汇牌价: one table, prices per 100 units of the foreign currency. The columns are found by their header, so a
/// reordered or wider table still reads right.
fn parse_boc(html: &str, name: &str, plausible: Plausible) -> std::result::Result<Quote, String> {
    let rows = table_rows(html);
    let is_header = |cells: &Vec<String>| cells.iter().any(|cell| cell == "现汇买入价") && cells.iter().any(|cell| cell.contains("货币名称"));
    let header_at = rows.iter().position(is_header).ok_or("中国银行牌价：没找到表头")?;
    let column = |word: &str| rows[header_at].iter().position(|cell| cell.contains(word));
    let name_column = column("货币名称").unwrap_or_default();
    let buy_column = rows[header_at].iter().position(|cell| cell == "现汇买入价").unwrap_or_default();
    let found = rows[header_at + 1..].iter().find(|cells| cells.get(name_column).is_some_and(|cell| cell == name));
    let found = found.ok_or_else(|| format!("中国银行牌价：没找到{name}"))?;
    let price = found.get(buy_column).map(String::as_str);
    let rate = price.map_or(f64::NAN, string_to_number) / 100.0;
    if !plausible(rate) {
        let shown = price.filter(|price| !price.is_empty()).unwrap_or("空");
        return Err(format!("中国银行牌价：{name}现汇买入价不对（{shown}）"));
    }
    let published: Vec<&str> = [column("发布日期"), column("发布时间")].into_iter().flatten().map(|at| found.get(at).map_or("", String::as_str)).collect();
    Ok(Quote { rate: four_places(rate), published_at: normalize_published_at(&published.join(" ")) })
}

pub fn parse_boc_usd(html: &str) -> std::result::Result<Quote, String> {
    parse_boc(html, "美元", plausible_usd)
}

pub fn parse_boc_try(html: &str) -> std::result::Result<Quote, String> {
    parse_boc(html, "土耳其里拉", plausible_try)
}

/// 工商银行: `{ data:[{ currencyENName:'USD', foreignBuy:'665.25', publishDate:'2026-11-16', publishTime:'09:53:59' }] }`,
/// prices per 100 USD.
pub fn parse_icbc_usd(text: &str) -> std::result::Result<Quote, String> {
    let answer = json::parse(&text.into()).map_err(|_| "返回的不是 JSON")?;
    let is_usd = |item: &&Value| item.get("currencyENName").text_or_empty().to_upper() == *"USD";
    let usd = answer.get("data").and_then(Value::as_arr).and_then(|items| items.iter().find(is_usd));
    let usd = usd.ok_or("工商银行牌价：没找到美元")?;
    let price = usd.get("foreignBuy");
    let rate = price.number() / 100.0;
    if !plausible_usd(rate) {
        let shown = price.filter(|price| **price != Value::Null).map_or("空".into(), Value::to_js_string);
        return Err(format!("工商银行牌价：美元现汇买入价不对（{shown}）"));
    }
    let published = format!("{} {}", usd.get("publishDate").text_or_empty(), usd.get("publishTime").text_or_empty());
    Ok(Quote { rate: four_places(rate), published_at: normalize_published_at(&published) })
}

/// The bank's rates of today, per euro: `<Cube time='2031-04-04'>` with one `<Cube currency='TRY' rate='…'/>` each.
pub fn parse_ecb_try(xml: &str) -> std::result::Result<Quote, String> {
    let day = regex!(r#"<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]"#).find(xml).and_then(|day| day.group(1)).map_or("", |day| &xml[day]);
    let per_euro = |rate: Option<regress::Match>| rate.and_then(|rate| rate.group(1)).map_or(f64::NAN, |rate| string_to_number(&xml[rate]));
    let cny = per_euro(regex!(r#"<Cube\s+currency=['"]CNY['"]\s+rate=['"]([0-9.]+)['"]"#).find(xml));
    let lira = per_euro(regex!(r#"<Cube\s+currency=['"]TRY['"]\s+rate=['"]([0-9.]+)['"]"#).find(xml));
    if !(cny > 0.0 && lira > 0.0) {
        return Err("欧洲央行汇率：没找到人民币或里拉".into());
    }
    let rate = cny / lira;
    if !plausible_try(rate) {
        return Err(format!("欧洲央行汇率：里拉折人民币不对（{}）", number_to_string(rate)));
    }
    Ok(Quote { rate: four_places(rate), published_at: day.into() })
}

/// The page says which charset it is in; Chinese bank pages are often GBK.
pub fn decode_html(body: &[u8]) -> String {
    let head: String = body.iter().take(4096).map(|b| *b as char).collect();
    let named = regex!(r#"charset\s*=\s*["']?([\w-]+)"#, "i").find(&head).and_then(|found| found.group(1)).map_or("utf-8", |name| &head[name]);
    let label = named.to_ascii_lowercase();
    let label = if ["gb2312", "gbk", "gb18030", "x-gbk"].contains(&label.as_str()) { "gb18030" } else { &label };
    match encoding_rs::Encoding::for_label_no_replacement(label.as_bytes()) {
        Some(encoding) => encoding.decode_with_bom_removal(body).0.into_owned(),
        None => String::from_utf8_lossy(body).into_owned(),
    }
}

type Parse = fn(&str) -> std::result::Result<Quote, String>;

struct Source {
    id: &'static str,
    label: &'static str,
    url: &'static str,
    parse: Parse,
    /// Counts only when every other source failed: a middle rate is not what a bank pays.
    fallback: bool,
}

const USD_SOURCES: &[Source] = &[
    Source { id: "boc", label: "中国银行现汇买入价", url: "https://www.boc.cn/sourcedb/whpj/", parse: parse_boc_usd, fallback: false },
    Source { id: "icbc", label: "工商银行现汇买入价", url: "https://papi.icbc.com.cn/exchanges/ns/getLatest", parse: parse_icbc_usd, fallback: false },
];
const TRY_SOURCES: &[Source] = &[
    Source { id: "boc", label: "中国银行现汇买入价", url: "https://www.boc.cn/sourcedb/whpj/", parse: parse_boc_try, fallback: false },
    Source { id: "ecb", label: "欧洲央行参考汇率", url: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml", parse: parse_ecb_try, fallback: true },
];

/// The date in Beijing (UTC+8).
fn beijing_day(ms: i64) -> String {
    date::iso_string(ms + 8 * HOUR_MS).chars().take(10).collect()
}

pub struct BankRate {
    cache_file: String,
    fetch: Fetch,
    now: fn() -> i64,
    sources: &'static [Source],
    plausible: Plausible,
    refreshing: Shared,
}

impl BankRate {
    pub fn usd(cache_file: String, fetch: Fetch, now: fn() -> i64) -> Arc<BankRate> {
        Arc::new(BankRate { cache_file, fetch, now, sources: USD_SOURCES, plausible: plausible_usd, refreshing: Shared::default() })
    }

    pub fn lira(cache_file: String, fetch: Fetch, now: fn() -> i64) -> Arc<BankRate> {
        Arc::new(BankRate { cache_file, fetch, now, sources: TRY_SOURCES, plausible: plausible_try, refreshing: Shared::default() })
    }

    fn ask(&self, source: &Source) -> std::result::Result<Obj, JsStr> {
        let headers = vec![
            ("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) TradeOrderSystem".into()),
            ("Accept", "text/html,application/json,*/*".into()),
        ];
        let body = (self.fetch)(source.url, &Options { headers, ..Options::default() })?;
        let quote = (source.parse)(&decode_html(&body))?;
        Ok(obj! { "source" => source.id, "sourceLabel" => source.label, "rate" => quote.rate, "publishedAt" => quote.published_at })
    }

    /// Asks every bank at the same time, one round at a time.
    fn refresh(&self) -> Result<Obj> {
        self.refreshing.run(|| {
            let answers: Vec<_> = std::thread::scope(|scope| {
                let asked: Vec<_> = self.sources.iter().map(|source| scope.spawn(|| self.ask(source))).collect();
                asked.into_iter().map(|asked| asked.join().unwrap_or_else(|_| Err("internal server error".into()))).collect()
            });
            let answered = |fallback: bool| self.sources.iter().zip(&answers).filter(move |(source, _)| source.fallback == fallback).filter_map(|(_, answer)| answer.as_ref().ok());
            let mut quotes: Vec<&Obj> = answered(false).collect();
            if quotes.is_empty() {
                quotes = answered(true).collect();
            }
            // The lower one; of two equal ones the first in the list.
            let rate = |quote: &Obj| quote.get("rate").number();
            let Some(lowest) = quotes.iter().copied().reduce(|low, quote| if rate(quote) < rate(low) { quote } else { low }) else {
                let mut why = JsStr::new();
                for (source, answer) in self.sources.iter().zip(&answers) {
                    why.push_str(if why.is_empty() { "" } else { "；" });
                    why.push_str(&format!("{}：", source.label));
                    why.push(&answer.as_ref().err().cloned().unwrap_or_default().head(120));
                }
                return Err(Error::new(why));
            };
            let failed: Vec<Value> = self.sources.iter().zip(&answers).filter(|(_, answer)| answer.is_err()).map(|(source, _)| source.id.into()).collect();
            let mut payload = lowest.clone();
            payload.set("quotes", quotes.iter().map(|quote| Value::Obj((*quote).clone())).collect::<Vec<_>>());
            payload.set("failed", failed);
            payload.set("fetchedAt", date::iso_string((self.now)()));
            atomic_write(&self.cache_file, json::stringify_obj(&payload).as_bytes())?;
            Ok(payload)
        })
    }

    pub fn query(self: &Arc<Self>) -> Result<Obj> {
        let usable = |cached: &Value| {
            let source = cached.get("source").and_then(Value::as_str);
            (self.plausible)(cached.get("rate").number()) && self.sources.iter().any(|known| source.is_some_and(|source| *source == *known.id))
        };
        let Some(cached) = cached(&self.cache_file).filter(usable) else { return self.refresh() };
        // Fetched today (Beijing time) counts for the day. Only an answer that still carries yesterday's rate, because it was
        // fetched just after midnight, is asked for again six hours later.
        let now = (self.now)();
        let today = beijing_day(now);
        let fetched = date::parse(&cached.get("fetchedAt").text_or_empty().to_utf8()).filter(|at| *at <= now && beijing_day(*at) == today);
        let published_today = cached.get("publishedAt").text_or_empty().head(10) == *today;
        if fetched.is_some_and(|at| published_today || now - at < EARLY_RETRY_MS) {
            return Ok(from_cache(&cached, false));
        }
        let mine = self.clone();
        std::thread::spawn(move || mine.refresh());
        Ok(from_cache(&cached, true))
    }
}
