//! The order sync alone, for scripts/test-laicai-sync.js, which runs the same checks on the one in Node. Not part of the app.
//! Arguments: the folder with the pictures and the address of 来财's stand-in. One line of JSON per call on stdin,
//! `{"call", "clock", "database", …}`, one per answer on stdout, `{"value": …}` or `{"error": "message"}`.
use ots_server::attachments::Attachments;
use ots_server::db::Db;
use ots_server::error::Result;
use ots_server::js::{JsStr, Maybe, Obj, Value, json};
use ots_server::laicai_sync::{LaicaiSync, Timing};
use ots_server::obj;
use ots_server::outbound::{Options, request_json};
use ots_server::storage::{Paths, SharedStorage, Storage};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

fn open(database: &str) -> Storage {
    let mut storage = Storage::new(Paths::new("/nowhere", "/nowhere"));
    storage.database = Some(Db::open(database).expect("the test's database"));
    storage.mode = "sqlite";
    storage
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [folder, laicai] = <[String; 2]>::try_from(args).expect("a folder and an address");
    let clock = Arc::new(AtomicI64::new(0));
    let storage = SharedStorage::new(Storage::new(Paths::new("/nowhere", "/nowhere")));
    let now = clock.clone();
    let timing = Timing { delay_ms: 5, now: Box::new(move || now.load(Ordering::SeqCst)), ..Timing::default() };
    let send = move |name: &str, options: &Options| {
        let mut options = options.clone();
        options.headers.push(("Authorization", format!("Bearer {}", "L".repeat(43))));
        request_json(&format!("{laicai}{name}"), &options)
    };
    let sync = LaicaiSync::start(storage.clone(), Attachments::new(&folder), timing, Box::new(send));
    let trial: Arc<Mutex<Option<Result<Obj>>>> = Arc::default();
    let (mut opened, mut kept) = (String::new(), None);
    for line in std::io::stdin().lines() {
        let asked = json::parse(&JsStr::from(line.expect("a line"))).expect("JSON");
        let asked = asked.as_obj().expect("an object");
        clock.store(asked.get("clock").number() as i64, Ordering::SeqCst);
        let database = asked.get("database").text_or_empty().to_string();
        if database != opened {
            *storage.lock() = open(&database);
            opened = database;
        }
        let nothing = Obj::new();
        let body = asked.get("body").and_then(Value::as_obj).unwrap_or(&nothing);
        let done = || Ok(Obj::new());
        let answer = match &*asked.get("call").text_or_empty().to_utf8() {
            "setOn" => sync.set_on(asked.get("on").truthy()),
            "status" => sync.status(&asked.get("order").text_or_empty().to_utf8()),
            "answer" => sync.answer(body),
            "retry" => sync.retry(body),
            "afterSave" => {
                sync.after_save(&mut storage.lock(), body.get("replaced").truthy());
                done()
            }
            "beforeRestore" => {
                kept = sync.before_restore(&mut storage.lock());
                done()
            }
            "afterRestore" => {
                sync.after_restore(&mut storage.lock(), kept.as_ref());
                done()
            }
            "resume" => {
                sync.resume();
                done()
            }
            "isBusy" => Ok(obj! { "busy" => sync.is_busy() }),
            "trial" => {
                let (sync, trial) = (sync.clone(), trial.clone());
                std::thread::spawn(move || {
                    let result = sync.trial();
                    *trial.lock().expect("no panic") = Some(result);
                });
                done()
            }
            "trialResult" => trial.lock().expect("no panic").take().unwrap_or_else(|| Ok(obj! { "running" => true })),
            other => panic!("unknown call {other}"),
        };
        let answer = match answer {
            Ok(value) => obj! { "value" => value },
            Err(error) => obj! { "error" => error.message },
        };
        println!("{}", json::stringify_obj(&answer));
    }
}
