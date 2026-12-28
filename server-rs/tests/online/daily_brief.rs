//! When the daily brief goes out, and that it goes out once (scripts/test-daily-brief.js).
use crate::common::{Folder, object, picked, refused};
use crate::until;
use ots_server::daily_brief::DailyBrief;
use ots_server::js::{Maybe, Obj, date, json};
use ots_server::lark_cli::Failure;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};

struct Lab {
    _folder: Folder,
    file: String,
    now: Arc<AtomicI64>,
    sent: Arc<Mutex<Vec<String>>>,
    fail: Arc<Mutex<Option<Failure>>>,
    allowed: Arc<AtomicBool>,
}

impl Lab {
    fn new(at: &str) -> Lab {
        let folder = Folder::new();
        let file = folder.path("daily-brief.json");
        let lab = Lab { _folder: folder, file, now: Arc::default(), sent: Arc::default(), fail: Arc::default(), allowed: Arc::new(AtomicBool::new(true)) };
        lab.at(at);
        lab
    }

    /// `2026-12-26T09:00`, local time
    fn at(&self, time: &str) {
        self.now.store(date::parse(&format!("{time}:00")).unwrap(), SeqCst);
    }

    fn start(&self) -> Arc<DailyBrief> {
        let (now, sent, fail, allowed) = (self.now.clone(), self.sent.clone(), self.fail.clone(), self.allowed.clone());
        let send = move |brief: &Obj| {
            sent.lock().unwrap().push(brief.get("date").text_or_empty().to_string());
            fail.lock().unwrap().clone().map_or(Ok(()), Err)
        };
        Arc::new(DailyBrief::new(self.file.clone(), Box::new(move || allowed.load(SeqCst)), Box::new(send), Box::new(move || now.load(SeqCst))))
    }

    fn sent(&self) -> String {
        self.sent.lock().unwrap().iter().map(|day| &day[8..]).collect::<Vec<_>>().join(" ")
    }

    fn fails(&self, kind: Option<&'static str>) {
        *self.fail.lock().unwrap() = kind.map(Failure::new);
    }
}

fn status(daily: &DailyBrief) -> String {
    daily.status().get("status").text_or_empty().to_string()
}

/// Looks at the clock and waits for what that started.
fn run(daily: &Arc<DailyBrief>) -> String {
    daily.run();
    until("the sending", || status(daily) != "sending");
    status(daily)
}

fn plan(time: &str, changed: bool) -> Obj {
    let brief = |day: u32| format!(r#"{{"date":"2026-12-{day}","title":"今天要做的","rows":[{{"icon":"💵","title":"要收的钱 1 笔","amount":"$2,575","lines":["Harbor Hair"]}}]}}"#);
    object(&format!(r#"{{"on":true,"time":"{time}","changed":{changed},"briefs":[{},{},{}]}}"#, brief(26), brief(27), brief(28)))
}

#[test]
fn it_goes_out_once_a_day_at_its_time() {
    let lab = Lab::new("2026-12-26T08:59");
    let daily = lab.start();
    assert_eq!((run(&daily).as_str(), lab.sent().as_str()), ("", ""), "no plan, nothing to send");
    daily.plan(&plan("09:00", false)).unwrap();
    assert_eq!((run(&daily).as_str(), lab.sent().as_str()), ("", ""), "not yet nine");
    lab.at("2026-12-26T09:00");
    // Two looks at once: the clock and a page that has just handed over its plan.
    daily.plan(&plan("09:00", false)).unwrap();
    assert_eq!((run(&daily).as_str(), lab.sent().as_str()), ("sent", "26"));
    let daily = lab.start();
    daily.plan(&plan("09:00", false)).unwrap();
    run(&daily);
    assert_eq!(lab.sent(), "26", "a restart does not send it again");
    let stored = object(&std::fs::read_to_string(&lab.file).unwrap());
    assert_eq!(stored.iter().map(|(key, _)| key.to_string()).collect::<Vec<_>>(), ["date", "at", "status"], "nothing of the brief is stored");

    lab.at("2026-12-27T09:00");
    run(&daily);
    assert_eq!(lab.sent(), "26 27", "the next day without a page: yesterday's plan covers it");
    lab.at("2026-12-28T14:00");
    let daily = lab.start();
    run(&daily);
    assert_eq!(lab.sent(), "26 27", "a restart alone sends nothing until a page has read the data");
    daily.plan(&plan("09:00", false)).unwrap();
    run(&daily);
    assert_eq!(lab.sent(), "26 27 28", "opened late: sent the same day");
    lab.at("2026-12-29T09:00");
    run(&daily);
    assert_eq!(lab.sent(), "26 27 28", "a day outside the plan is not sent");
}

#[test]
fn a_new_time_that_has_passed_counts_from_tomorrow() {
    let lab = Lab::new("2026-12-26T14:00");
    let daily = lab.start();
    assert_eq!(picked(&daily.plan(&plan("09:00", true)).unwrap(), "status"), r#"["skipped"]"#);
    run(&daily);
    assert_eq!(lab.sent(), "", "ticked in the afternoon: from tomorrow");
    daily.plan(&plan("15:00", true)).unwrap();
    run(&daily);
    lab.at("2026-12-26T15:00");
    run(&daily);
    assert_eq!(lab.sent(), "26", "moved to later today: today after all");
    lab.at("2026-12-27T15:00");
    daily.plan(&object(r#"{"on":false}"#)).unwrap();
    run(&daily);
    assert_eq!(lab.sent(), "26", "off");
    lab.allowed.store(false, SeqCst);
    daily.plan(&plan("09:00", false)).unwrap();
    run(&daily);
    assert_eq!(lab.sent(), "26", "not logged in, or Feishu not set up");
    for body in [plan("25:00", false), object(r#"{"on":true}"#)] {
        refused(daily.plan(&body), 400, "简报的时间要写成 09:00 这样");
    }
}

#[test]
fn a_failure_is_tried_again_while_that_cannot_send_it_twice() {
    let lab = Lab::new("2026-12-26T09:00");
    let daily = lab.start();
    lab.fails(Some("network"));
    daily.plan(&plan("09:00", false)).unwrap();
    assert_eq!(run(&daily), "failed");
    assert_eq!(picked(&daily.status(), "error"), r#"["连不上飞书（网络断开或代理不通）：联网后再重新发送"]"#);
    let count = |at: &str, kind| {
        lab.at(at);
        lab.fails(kind);
        run(&daily);
        lab.sent.lock().unwrap().len()
    };
    assert_eq!(count("2026-12-26T09:05", Some("network")), 1, "not again within ten minutes");
    assert_eq!(count("2026-12-26T12:00", Some("network")), 2, "offline all morning: still tried at noon");
    // From here on it may have arrived: only while Feishu still knows the key.
    assert_eq!(count("2026-12-26T12:10", Some("timeout")), 3);
    assert_eq!(count("2026-12-26T12:20", Some("network")), 4);
    assert_eq!(count("2026-12-26T13:00", None), 4, "fifty minutes after the doubtful one");
    assert_eq!(status(&daily), "failed");
    assert_eq!(count("2026-12-27T09:00", None), 5, "the next day starts anew");
    assert_eq!(status(&daily), "sent");
}

#[test]
fn what_cannot_be_written_down_is_not_sent() {
    let lab = Lab::new("2026-12-26T09:00");
    std::fs::create_dir(&lab.file).unwrap();
    let daily = lab.start();
    // Handing over the plan still works; only the brief stays here.
    daily.plan(&plan("09:00", false)).unwrap();
    daily.run();
    assert_eq!(lab.sent(), "", "a full disk must not turn one message into one every 20 seconds");
    std::fs::remove_dir(&lab.file).unwrap();
    std::fs::write(&lab.file, r#"{"date":"2026-12-26","status":"sending","at":""#).unwrap();
    let daily = lab.start();
    daily.plan(&plan("09:00", false)).unwrap();
    assert_eq!(run(&daily), "sent", "a file that is cut off counts as none");
    assert!(json::parse(&std::fs::read_to_string(&lab.file).unwrap().into()).is_ok());
}

#[test]
fn a_server_that_ended_halfway_tries_again_only_while_the_key_holds() {
    let lab = Lab::new("2026-12-26T09:20");
    let left = |minute: u32| {
        let at = date::iso_string(date::parse(&format!("2026-12-26T09:{minute:02}:00")).unwrap());
        std::fs::write(&lab.file, format!(r#"{{"date":"2026-12-26","at":"{at}","status":"sending","unsureSince":"{at}"}}"#)).unwrap();
        let daily = lab.start();
        daily.plan(&plan("09:00", false)).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        lab.sent.lock().unwrap().len()
    };
    assert_eq!(left(15), 0, "five minutes ago: not yet");
    assert_eq!(left(5), 1, "a quarter of an hour ago: again, with the same key");
    lab.at("2026-12-26T10:10");
    assert_eq!(left(5), 1, "over an hour ago Feishu would take it for a new message");
}
