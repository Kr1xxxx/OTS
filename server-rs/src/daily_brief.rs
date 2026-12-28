//! The daily brief to the Feishu group: when it goes out, and that it goes out once a day (daily-brief.js).
//!
//! The page writes the brief (it knows the rules for reminders, tasks and money) and hands over the coming days after every
//! change. The plan stays in memory, so nothing goes out before a page has read the current data, and an old plan is never sent
//! after a restart. This module looks at the clock, because the page's own timers slow down or stop while the window is closed.
//! daily-brief.json says only what happened today: which day, sent or not.
use crate::error::{Result, http_error};
use crate::file_store::{atomic_write, read_json};
use crate::js::{JsStr, Maybe, Obj, Value, date, json};
use crate::lark_cli::Failure;
use crate::store_fields::{Field, local_date_at};
use crate::{obj, regex};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

const MINUTE: i64 = 60_000;
/// Feishu takes a second message with the same key for the first one, but only within an hour.
const SAME_KEY_MS: i64 = 50 * MINUTE;
const RETRY_MS: i64 = 10 * MINUTE;
const CHECK_EVERY: Duration = Duration::from_secs(20);

struct Plan {
    time: String,
    briefs: Vec<Obj>,
}

fn head(value: Field, length: usize) -> JsStr {
    value.and_then(Value::as_str).map(|text| text.head(length)).unwrap_or_default()
}

fn list(value: Field<'_>, length: usize) -> impl Iterator<Item = &Value> {
    value.and_then(Value::as_arr).unwrap_or_default().iter().take(length)
}

/// Nothing when the brief is off.
fn normalize(body: &Obj) -> Result<Option<Plan>> {
    if body.get("on") != Some(&Value::Bool(true)) {
        return Ok(None);
    }
    let time = body.get("time").and_then(Value::as_str).map(|time| time.to_string()).unwrap_or_default();
    if regex!(r"^([01]\d|2[0-3]):[0-5]\d$").find(&time).is_none() {
        return Err(http_error(400, "简报的时间要写成 09:00 这样"));
    }
    let row = |row: &Value| -> Value {
        let lines = list(row.get("lines"), 10).map(|line| head(Some(line), 300)).filter(|line| !line.is_empty()).map(Value::Str);
        let lines: Vec<Value> = lines.collect();
        obj! { "icon" => head(row.get("icon"), 8), "title" => head(row.get("title"), 100), "amount" => head(row.get("amount"), 100), "lines" => lines }.into()
    };
    let is_day = |brief: &&Value| brief.get("date").is_some_and(|date| regex!(r"^\d{4}-\d{2}-\d{2}$").find(&date.to_js_string().to_utf8()).is_some());
    let briefs = list(body.get("briefs"), 8).filter(is_day).map(|brief| {
        let rows: Vec<Value> = list(brief.get("rows"), 10).map(row).collect();
        obj! { "date" => brief.get("date").cloned(), "title" => head(brief.get("title"), 100), "rows" => rows }
    });
    Ok(Some(Plan { time, briefs: briefs.collect() }))
}

#[derive(Default)]
struct Day {
    plan: Option<Plan>,
    record: Obj,
    sending: bool,
}

type SendBrief = dyn Fn(&Obj) -> std::result::Result<(), Failure> + Send + Sync;

pub struct DailyBrief {
    file: String,
    can_send: Box<dyn Fn() -> bool + Send + Sync>,
    send: Box<SendBrief>,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
    day: Mutex<Day>,
}

fn local_time(ms: i64) -> String {
    let at = date::local_fields(ms);
    format!("{:02}:{:02}", at.hour, at.minute)
}

impl DailyBrief {
    pub fn new(file: String, can_send: Box<dyn Fn() -> bool + Send + Sync>, send: Box<SendBrief>, now: Box<dyn Fn() -> i64 + Send + Sync>) -> DailyBrief {
        // Unreadable or not there: no brief has gone out yet.
        let record = read_json(&file).ok().and_then(|record| record.as_obj().cloned()).unwrap_or_default();
        DailyBrief { file, can_send, send, now, day: Mutex::new(Day { record, ..Day::default() }) }
    }

    /// Looks at the clock from now on.
    pub fn start(self: &Arc<Self>) {
        let brief = self.clone();
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(CHECK_EVERY);
                brief.run();
            }
        });
    }

    fn day(&self) -> MutexGuard<'_, Day> {
        self.day.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn write(&self, day: &mut Day, record: Obj) -> Result<()> {
        day.record = record;
        atomic_write(&self.file, json::stringify_obj(&day.record).as_bytes())
    }

    fn of_today(day: &Day, at: i64) -> Option<&Obj> {
        Some(&day.record).filter(|record| record.get("date") == Some(&local_date_at(at).into()))
    }

    fn due(&self, day: &Day, at: i64) -> Option<Obj> {
        let plan = day.plan.as_ref().filter(|plan| plan.time <= local_time(at) && (self.can_send)())?;
        if let Some(done) = Self::of_today(day, at) {
            let is = |status: &str| done.get("status") == Some(&status.into());
            let since = |name: &str| done.get(name).or_none().and_then(|moment| date::parse(&moment.to_js_string().to_utf8())).map(|moment| at - moment);
            if is("sent") || is("skipped") || since("at").is_some_and(|past| past < RETRY_MS) || since("unsureSince").is_some_and(|past| past >= SAME_KEY_MS) {
                return None;
            }
        }
        plan.briefs.iter().find(|brief| brief.get("date") == Some(&local_date_at(at).into())).cloned()
    }

    /// Sends the brief when it is time, in a thread of its own.
    pub fn run(self: &Arc<Self>) {
        let mut day = self.day();
        let at = (self.now)();
        let Some(brief) = (if day.sending { None } else { self.due(&day, at) }) else { return };
        let unsure_before = Self::of_today(&day, at).and_then(|done| done.get("unsureSince")).text_or_empty();
        let entry = obj! { "date" => brief.get("date").cloned(), "at" => date::iso_string(at) };
        let with = |status: &str, more: Obj| {
            let mut record = entry.clone();
            record.set("status", status);
            more.iter().for_each(|(name, value)| record.set(name, value));
            record
        };
        let unsure = if unsure_before.is_empty() { date::iso_string(at).into() } else { unsure_before.clone() };
        // Written down first: when the server stops halfway, or cannot write at all, the group does not get it twice.
        if let Err(error) = self.write(&mut day, with("sending", obj! { "unsureSince" => &unsure })) {
            return crate::log!("Daily brief: {}", error.message);
        }
        day.sending = true;
        let (sent, failed) = (with("sent", Obj::new()), with("failed", Obj::new()));
        let this = self.clone();
        std::thread::spawn(move || {
            let result = match (this.send)(&brief) {
                Ok(()) => sent,
                Err(failure) => {
                    // After these the message may have arrived all the same; after every other kind it certainly has not.
                    let may_have_arrived = matches!(failure.kind, "timeout" | "generic");
                    let mut failed = failed;
                    failed.set("error", failure.message);
                    failed.set("unsureSince", if may_have_arrived { unsure } else { unsure_before });
                    failed
                }
            };
            let mut day = this.day();
            day.sending = false;
            if let Err(error) = this.write(&mut day, result) {
                crate::log!("Daily brief: {}", error.message);
            }
        });
    }

    /// body: `{ on, time, briefs, changed }`. changed: the switch or the time was just changed on the settings page. When the new
    /// time has already passed today, the first brief goes out tomorrow, not the moment the box is ticked.
    pub fn plan(self: &Arc<Self>, body: &Obj) -> Result<Obj> {
        let next = normalize(body)?;
        {
            let mut day = self.day();
            let at = (self.now)();
            if let Some(next) = next.as_ref().filter(|_| body.get("changed") == Some(&Value::Bool(true))) {
                let passed = next.time <= local_time(at);
                let done = Self::of_today(&day, at).map(|done| done.get("status") == Some(&"skipped".into()));
                if done.is_none() && passed {
                    self.write(&mut day, obj! { "date" => local_date_at(at), "at" => date::iso_string(at), "status" => "skipped" })?;
                } else if done == Some(true) && !passed {
                    self.write(&mut day, Obj::new())?;
                }
            }
            day.plan = next;
        }
        self.run();
        Ok(self.status())
    }

    /// What happened today, for the settings page.
    pub fn status(&self) -> Obj {
        let day = self.day();
        let done = Self::of_today(&day, (self.now)());
        let said = |name: &str| done.and_then(|done| done.get(name)).or_none().cloned().unwrap_or_else(|| "".into());
        obj! { "ok" => true, "status" => said("status"), "at" => said("at"), "error" => said("error") }
    }
}
