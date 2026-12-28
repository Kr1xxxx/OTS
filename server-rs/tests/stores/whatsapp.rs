//! scripts/test-whatsapp-sync.js, and the renames of test-sqlite-storage.js as far as they are the store's.
use crate::common::*;
use ots_server::db::Db;
use ots_server::error::Result;
use ots_server::js::{Obj, Value, json};
use ots_server::whatsapp::{WhatsApp, move_chats, rename_customers};

const CHAT: &str = r#"{"account":"Business A","chatId":"12025550128@c.us","title":"Bob"}"#;
const MESSAGE: &str = r#"{"id":"m1","text":"Hello <script>doNotRun()</script>","direction":"in","timestamp":"[10:20, 21/09/2026]","kind":"text"}"#;

fn database(folder: &Folder) -> Db {
    let db = Db::open(&folder.path("chats.sqlite")).unwrap();
    db.exec("CREATE TABLE customers(name TEXT PRIMARY KEY, data_json TEXT NOT NULL)").unwrap();
    WhatsApp::prepare(&db).unwrap();
    db
}

fn add(db: &Db, name: &str, phones: &str) {
    db.run("INSERT INTO customers VALUES(?, ?)", &[name.into(), (&format!(r#"{{"phones":{phones}}}"#)).into()]).unwrap();
}

#[track_caller]
fn says<T>(result: Result<T>, part: &str) {
    let message = result.err().expect("not refused").message.to_string();
    assert!(message.contains(part), "{message}");
}

struct Chats<'a>(WhatsApp<'a>);

impl Chats<'_> {
    fn found(&self, input: &str) -> Vec<String> {
        list(&self.0.search(&value(input)).unwrap(), "customers").iter().map(|found| string(found, "name")).collect()
    }

    fn search(&self) -> Obj {
        self.0.search(&value(CHAT)).unwrap()
    }

    fn bind(&self, changes: &str) -> Result<String> {
        self.0.bind(&with(&object(CHAT), changes).into()).map(|answer| string(&answer, "customer"))
    }

    /// Sends one message, MESSAGE with these changes.
    fn sync(&self, chat: &str, message: &str) -> Result<String> {
        let message = with(&object(MESSAGE), message);
        let input = with(&object(CHAT), chat);
        let input = with(&input, &format!(r#"{{"messages":[{}]}}"#, json::stringify_obj(&message)));
        self.0.sync(&input.into()).map(|answer| picked(&answer, "inserted updated duplicate customer"))
    }

    fn of(&self, customer: &str) -> (f64, Vec<Obj>) {
        let answer = self.0.messages(customer, "", 50).unwrap();
        (answer.get("total").unwrap().to_number(), list(&answer, "messages"))
    }
}

#[test]
fn customers_chats_and_messages() {
    let folder = Folder::new();
    let db = database(&folder);
    add(&db, "Alice", r#"["+1 (202) 555-0127","+44 7700 900127"]"#);
    add(&db, "Bob", r#"["+1 2025550128"]"#);
    let chats = Chats(WhatsApp::new(&db));
    assert_eq!(chats.found(r#"{"phone":"+1 2025550127"}"#), ["Alice"]);
    assert!(chats.found(r#"{"phone":"5550127"}"#).is_empty());
    add(&db, "Duplicate", r#"["+1 2025550127"]"#);
    assert_eq!(chats.found(r#"{"phone":"+1 2025550127"}"#).len(), 2);
    assert_eq!(chats.found(r#"{"query":"Alice"}"#), ["Alice"]);

    says(chats.sync("{}", "{}"), "关联");
    says(chats.bind(r#"{"customer":"Missing"}"#), "客户");
    assert_eq!(chats.bind(r#"{"customer":"Bob"}"#).unwrap(), "Bob");
    assert_eq!(chats.sync("{}", "{}").unwrap(), r#"[1,0,0,"Bob"]"#);
    assert_eq!(chats.sync("{}", "{}").unwrap(), r#"[0,0,1,"Bob"]"#);
    says(chats.bind(r#"{"customer":"Alice"}"#), "关联");
    assert_eq!(string(&chats.of("Bob").1[0], "text"), string(&object(MESSAGE), "text"));
    assert!(chats.of("Alice").1.is_empty());
    says(chats.sync(r#"{"chatId":"123@g.us"}"#, "{}"), "群聊");
    says(chats.sync(r#"{"account":"Business B"}"#, "{}"), "关联");
    chats.bind(r#"{"account":"Business B","customer":"Alice"}"#).unwrap();
    assert_eq!(chats.sync(r#"{"account":"Business B"}"#, "{}").unwrap(), r#"[1,0,0,"Alice"]"#);
    assert_eq!(chats.of("Alice").0, 1.0);
    says(chats.sync("{}", r#"{"id":"bad","direction":"invalid"}"#), "方向");
    assert_eq!(chats.of("Bob").0, 1.0, "an invalid batch writes nothing");

    for number in 2..=55 {
        chats.sync("{}", &format!(r#"{{"id":"m{number}"}}"#)).unwrap();
    }
    let first = chats.0.messages("Bob", "", 20).unwrap();
    let second = chats.0.messages("Bob", &first.get("nextBefore").unwrap().to_js_string().to_string(), 20).unwrap();
    let mut ids: Vec<_> = [&first, &second].iter().flat_map(|page| list(page, "messages")).map(|message| string(&message, "id")).collect();
    ids.sort();
    ids.dedup();
    assert_eq!((ids.len(), first.get("total").unwrap().to_number()), (40, 55.0));

    // What loads late fills an empty capture.
    chats.sync("{}", r#"{"id":"hydration","kind":"other","text":"","timestamp":""}"#).unwrap();
    assert_eq!(chats.sync("{}", r#"{"id":"hydration","text":"Now loaded","timestamp":"[10:30, 21/09/2026]"}"#).unwrap(), r#"[0,1,0,"Bob"]"#);
    assert_eq!(string(&chats.of("Bob").1[0], "text"), "Now loaded");

    // A renamed customer keeps the chat.
    assert_eq!(move_chats(&db, &"Bob".into(), &"Robert".into(), None).unwrap().len(), 1);
    add(&db, "Robert", r#"["+1 2025550128"]"#);
    db.exec("DELETE FROM customers WHERE name = 'Bob'").unwrap();
    assert_eq!(chats.of("Robert").0, 56.0);
    assert_eq!(chats.sync("{}", r#"{"id":"after-rename"}"#).unwrap(), r#"[1,0,0,"Robert"]"#);

    // Bound to a customer that is gone: nothing comes in, and the user can choose another.
    db.exec("UPDATE whatsapp_conversations SET customer = 'Gone' WHERE customer = 'Robert'").unwrap();
    says(chats.sync("{}", "{}"), "关联");
    assert_eq!(picked(&chats.search(), "binding staleCustomer"), r#"[null,"Gone"]"#);
    assert_eq!(chats.bind(r#"{"customer":"Robert"}"#).unwrap(), "Robert");
    assert_eq!(chats.of("Robert").0, 57.0, "with its history");
    says(chats.bind(r#"{"customer":"Alice"}"#), "关联");
}

#[test]
fn the_host_and_the_server_cannot_both_bind_one_chat() {
    let folder = Folder::new();
    let first = database(&folder);
    add(&first, "Alice", "[]");
    add(&first, "Bob", "[]");
    let second = Db::open(&folder.path("chats.sqlite")).unwrap();
    second.exec("PRAGMA busy_timeout = 0").unwrap();
    let other = Chats(WhatsApp::new(&second));
    first.exec("BEGIN IMMEDIATE").unwrap();
    let held = Chats(WhatsApp::in_transaction(&first));
    says(other.bind(r#"{"customer":"Bob"}"#), "locked");
    assert_eq!(held.bind(r#"{"customer":"Alice"}"#).unwrap(), "Alice");
    says(other.bind(r#"{"customer":"Bob"}"#), "locked");
    first.exec("COMMIT").unwrap();
    says(other.bind(r#"{"customer":"Bob"}"#), "关联");
    assert_eq!(string(at(&other.search(), "binding"), "customer"), "Alice");
}

#[test]
fn renames() {
    let folder = Folder::new();
    let empty = Db::open(&folder.path("empty.sqlite")).unwrap();
    assert!(move_chats(&empty, &"A".into(), &"B".into(), None).unwrap().is_empty(), "before there are WhatsApp tables");

    let db = database(&folder);
    let chats = Chats(WhatsApp::new(&db));
    for (name, account) in [("A", "one"), ("A", "two"), ("B", "three")] {
        db.run("INSERT OR IGNORE INTO customers VALUES(?, '{}')", &[name.into()]).unwrap();
        chats.bind(&format!(r#"{{"account":"{account}","customer":"{name}"}}"#)).unwrap();
    }
    let owners = || {
        let rows = db.all("SELECT account || ' ' || customer AS line FROM whatsapp_conversations ORDER BY account", &[]).unwrap();
        rows.iter().map(|row| string(row, "line")).collect::<Vec<_>>().join(", ")
    };
    // Two customers that took each other's name end up with their own chats.
    rename_customers(&db, &[("A".into(), "B".into()), ("B".into(), "A".into())]).unwrap();
    assert_eq!(owners(), "one B, three A, two B");
    // An undo moves exactly the chats that had moved.
    let one: [Value; 1] = [value(r#"{"account":"one","chatId":"12025550128@c.us"}"#)];
    assert_eq!(json::stringify(&Value::Arr(move_chats(&db, &"B".into(), &"A".into(), Some(&one)).unwrap())), json::stringify(&Value::Arr(one.to_vec())));
    assert_eq!(owners(), "one A, three A, two B");
}
