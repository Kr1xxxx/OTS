//! When the exchange rates are asked for, which bank counts, and what happens when nobody answers (test-usd-cny-rate.js,
//! test-try-cny-rate.js, test-ecb-exchange.js). How each answer is read is compared by scripts/rust-modules-diff.js.
//! Every table below is made up in the shape of the real answers.
use crate::common::{Folder, object, picked, string, with};
use crate::until;
use ots_server::js::{JsStr, Maybe, Obj, date, json};
use ots_server::rates::{BankRate, EcbRates, Fetch};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const HOUR: i64 = 60 * 60 * 1000;

/// What each bank answers, and how often each was asked.
#[derive(Default)]
struct Banks {
    answers: Mutex<HashMap<&'static str, Result<String, &'static str>>>,
    asked: Mutex<Vec<String>>,
}

impl Banks {
    fn says(&self, bank: &'static str, answer: impl Into<String>) {
        self.answers.lock().unwrap().insert(bank, Ok(answer.into()));
    }

    fn fails(&self, bank: &'static str, why: &'static str) {
        self.answers.lock().unwrap().insert(bank, Err(why));
    }

    fn asked(&self) -> String {
        let mut asked = self.asked.lock().unwrap().clone();
        asked.sort();
        asked.join(" ")
    }

    fn fetch(self: &Arc<Self>) -> Fetch {
        let banks = self.clone();
        Arc::new(move |url, _| {
            let host = url.split('/').nth(2).unwrap();
            banks.asked.lock().unwrap().push(host.into());
            // Long enough for a second caller to come while the first one waits.
            std::thread::sleep(Duration::from_millis(30));
            banks.answers.lock().unwrap()[host].clone().map(String::into_bytes).map_err(JsStr::from)
        })
    }
}

const BOC: &str = "www.boc.cn";
const ICBC: &str = "papi.icbc.com.cn";
const ECB: &str = "www.ecb.europa.eu";

fn boc(name: &str, price: &str) -> String {
    let row = |cells: [&str; 4]| format!("<tr>{}</tr>", cells.map(|cell| format!("<td>{cell}</td>")).concat());
    format!("<table>{}{}</table>", row(["货币名称", "现汇买入价", "发布日期", "发布时间"]), row([name, price, "2031.04.05", "09:15:00"]))
}

fn icbc(price: &str) -> String {
    format!(r#"{{"data":[{{"currencyENName":"USD","foreignBuy":"{price}","publishDate":"2031-04-05","publishTime":"08:41:07"}}]}}"#)
}

fn read(file: &str) -> Obj {
    std::fs::read_to_string(file).map(|text| object(&text)).unwrap_or_default()
}

/// The request that a stale answer started writes its file and only then counts as over; asked in between, the rate would
/// wait for that one instead of starting the next. The thread behind it holds the only other reference.
fn settled<T>(rate: &Arc<T>) {
    until("the request behind it", || Arc::strong_count(rate) == 1);
}

/// Two callers at the same moment.
fn twice(ask: impl Fn() -> Obj + Sync) -> Obj {
    let (first, second) = std::thread::scope(|scope| {
        let other = scope.spawn(&ask);
        (ask(), other.join().unwrap())
    });
    assert_eq!(json::stringify_obj(&first), json::stringify_obj(&second));
    first
}

#[test]
fn the_lower_bank_counts_and_is_asked_once_a_day() {
    static NOW: AtomicI64 = AtomicI64::new(0);
    let later = |hours: i64| NOW.fetch_add(hours * HOUR, SeqCst);
    NOW.store(date::parse("2031-04-05T02:00:00Z").unwrap(), SeqCst);
    let folder = Folder::new();
    let file = folder.path("usd.json");
    let banks = Arc::new(Banks::default());
    banks.says(BOC, boc("美元", "612.34"));
    banks.says(ICBC, icbc("614.40"));
    let rate = BankRate::usd(file.clone(), banks.fetch(), || NOW.load(SeqCst));
    let ask = || rate.query().unwrap();
    let brief = |answer: &Obj| picked(answer, "source rate failed cached stale");
    let cached = |expected: &str| {
        until(expected, || picked(&read(&file), "source rate failed") == expected);
        settled(&rate);
    };

    let first = twice(ask);
    assert_eq!(banks.asked(), format!("{ICBC} {BOC}"), "two callers share one request to each bank");
    let of_boc = r#"{"source":"boc","sourceLabel":"中国银行现汇买入价","rate":6.1234,"publishedAt":"2031-04-05 09:15"}"#;
    let of_icbc = r#"{"source":"icbc","sourceLabel":"工商银行现汇买入价","rate":6.144,"publishedAt":"2031-04-05 08:41"}"#;
    let whole = with(&object(of_boc), &format!(r#"{{"quotes":[{of_boc},{of_icbc}],"failed":[],"fetchedAt":"2031-04-05T02:00:00.000Z"}}"#));
    assert_eq!(json::stringify_obj(&first), json::stringify_obj(&whole));
    assert_eq!(json::stringify_obj(&read(&file)), json::stringify_obj(&whole));

    // For the rest of that day in Beijing, 15:00 and 23:00, it comes from the file.
    for hours in [5, 8] {
        later(hours);
        assert_eq!(brief(&ask()), r#"["boc",6.1234,[],true,null]"#);
    }
    assert_eq!(banks.asked.lock().unwrap().len(), 2);

    // 01:00 the next day: the old one at once, the new one behind it.
    later(2);
    banks.says(ICBC, icbc("611.11"));
    assert_eq!(brief(&ask()), r#"["boc",6.1234,[],true,true]"#);
    cached(r#"["icbc",6.1111,[]]"#);
    // Asked today, published yesterday: again only after six hours.
    later(3);
    assert_eq!(brief(&ask()), r#"["icbc",6.1111,[],true,null]"#);
    assert_eq!(banks.asked.lock().unwrap().len(), 4);
    later(4);
    banks.fails(ICBC, "offline");
    assert_eq!(brief(&ask()), r#"["icbc",6.1111,[],true,true]"#);
    cached(r#"["boc",6.1234,["icbc"]]"#);
    // One bank changed its page: the other one alone, though it is not the lower one.
    later(24);
    banks.says(BOC, "<html>页面改版了</html>");
    banks.says(ICBC, icbc("620.00"));
    ask();
    cached(r#"["icbc",6.2,["boc"]]"#);

    // Nobody answers: the old one stays, marked as such.
    later(24);
    banks.fails(ICBC, "offline too");
    let before = banks.asked.lock().unwrap().len();
    assert_eq!(brief(&ask()), r#"["icbc",6.2,["boc"],true,true]"#);
    until("both asked", || banks.asked.lock().unwrap().len() == before + 2);
    settled(&rate);
    cached(r#"["icbc",6.2,["boc"]]"#);

    // Without an old one: both reasons, and nothing written.
    std::fs::remove_file(&file).unwrap();
    let message = rate.query().unwrap_err().message.to_string();
    assert_eq!(message, "中国银行现汇买入价：中国银行牌价：没找到表头；工商银行现汇买入价：offline too");
    assert!(!std::path::Path::new(&file).exists());

    // Kept from a source that is no longer asked (V3.171 to V3.173).
    std::fs::write(&file, format!(r#"{{"rate":6.5,"source":"cfets","fetchedAt":"{}"}}"#, date::iso_string(NOW.load(SeqCst)))).unwrap();
    banks.says(BOC, boc("美元", "612.34"));
    assert_eq!(brief(&ask()), r#"["boc",6.1234,["icbc"],null,null]"#);
}

#[test]
fn the_central_bank_counts_for_the_lira_only_when_the_bank_fails() {
    static NOW: AtomicI64 = AtomicI64::new(0);
    NOW.store(date::parse("2031-04-05T02:00:00Z").unwrap(), SeqCst);
    let folder = Folder::new();
    let file = folder.path("try.json");
    let banks = Arc::new(Banks::default());
    banks.says(BOC, boc("土耳其里拉", "14.10"));
    banks.says(ECB, "<Cube time='2031-04-04'><Cube currency='CNY' rate='7.0000'/><Cube currency='TRY' rate='50.00'/></Cube>");
    let rate = BankRate::lira(file.clone(), banks.fetch(), || NOW.load(SeqCst));
    let first = rate.query().unwrap();
    assert_eq!(picked(&first, "source rate failed"), r#"["boc",0.141,[]]"#, "though the other one is lower");
    assert_eq!(first.get("quotes").and_then(|quotes| quotes.as_arr()).unwrap().len(), 1);

    NOW.fetch_add(29 * HOUR, SeqCst);
    banks.fails(BOC, "offline");
    assert_eq!(picked(&rate.query().unwrap(), "rate stale"), "[0.141,true]");
    let expected = r#"["ecb",0.14,"欧洲央行参考汇率","2031-04-04",["boc"]]"#;
    until("the other one", || picked(&read(&file), "source rate sourceLabel publishedAt failed") == expected);
    settled(&rate);
    std::fs::remove_file(&file).unwrap();
    banks.fails(ECB, "offline too");
    assert_eq!(rate.query().unwrap_err().message.to_string(), "中国银行现汇买入价：offline；欧洲央行参考汇率：offline too");
}

#[test]
fn the_history_is_kept_for_a_day() {
    let folder = Folder::new();
    let file = folder.path("ecb.json");
    let day = |usd: &str| format!("<Cube><Cube time='2026-08-28'><Cube currency='USD' rate='{usd}'/><Cube currency='JPY' rate='170.1'/></Cube></Cube>");
    let banks = Arc::new(Banks::default());
    banks.says(ECB, day("1.2000"));
    let rates = EcbRates::new(file.clone(), banks.fetch());
    let ask = || rates.query().unwrap();
    assert_eq!(picked(&twice(ask), "rates"), r#"[[{"date":"2026-08-28","rates":{"EUR":1,"USD":1.2}}]]"#);
    assert_eq!(banks.asked(), ECB, "two callers share one download");
    assert_eq!(picked(&ask(), "cached stale"), "[true,null]");
    assert_eq!(banks.asked(), ECB);

    let mut old = read(&file);
    old.set("updatedAt", date::iso_string(date::now_ms() - 25 * HOUR));
    std::fs::write(&file, json::stringify_obj(&old)).unwrap();
    banks.says(ECB, day("1.2500"));
    assert_eq!(picked(&ask(), "rates cached stale"), r#"[[{"date":"2026-08-28","rates":{"EUR":1,"USD":1.2}}],true,true]"#);
    until("the new history", || picked(&read(&file), "rates").contains("1.25"));
    settled(&rates);
    assert_ne!(string(&read(&file), "updatedAt"), old.get("updatedAt").text_or_empty().to_string());

    std::fs::remove_file(&file).unwrap();
    banks.fails(ECB, "offline");
    assert_eq!(rates.query().unwrap_err().message.to_string(), "offline");
    banks.says(ECB, "<html>maintenance</html>");
    assert_eq!(rates.query().unwrap_err().message.to_string(), "ECB 未返回历史汇率");
    assert!(!std::path::Path::new(&file).exists());
}
