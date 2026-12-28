//! scripts/test-my-task-store.js: the store of the user's own tasks, on a clock and in a time zone of the test's own.
use ots_server::db::Db;
use ots_server::error::Result;
use ots_server::js::{Obj, Value, date, json};
use ots_server::my_tasks::MyTasks;
use ots_server::obj;
use std::cell::Cell;
use std::sync::Once;

mod common;
use common::*;

const SEEDED: &str = r#"[{"id":"todo","name":"待开始","position":0},{"id":"doing","name":"进行中","position":1}]"#;
const OLD: &str = "2024-01-01T00:00:00.000Z";

thread_local! {
    /// Every test runs on a thread of its own.
    static CLOCK: Cell<i64> = const { Cell::new(0) };
}

fn wait(ms: i64) {
    CLOCK.set(CLOCK.get() + ms);
}

fn now() -> String {
    date::iso_string(CLOCK.get())
}

/// 02:00 UTC is 10:00 in Shanghai.
fn clock_to(day: &str) {
    CLOCK.set(date::parse(&format!("{day}T02:00:00.000Z")).unwrap());
}

struct Setup {
    db: Db,
    _folder: Folder,
}

impl Setup {
    fn new() -> Setup {
        static ZONE: Once = Once::new();
        // Safe: every test comes through here before anything reads the environment.
        ZONE.call_once(|| unsafe { std::env::set_var("TZ", "Asia/Shanghai") });
        clock_to("2024-06-01");
        let folder = Folder::new();
        let db = Db::open(&folder.path("tasks.sqlite")).unwrap();
        MyTasks::prepare(&db).unwrap();
        Setup { db, _folder: folder }
    }

    fn store(&self) -> MyTasks<'_> {
        MyTasks::with_clock(&self.db, || CLOCK.get())
    }

    fn list(&self) -> Obj {
        self.store().list().unwrap()
    }

    fn tasks(&self) -> Vec<Obj> {
        list(&self.list(), "tasks")
    }

    fn save(&self, task: &Obj) -> Result<Obj> {
        self.store().save(&obj! { "task" => task.clone() })
    }

    fn add(&self, title: &str, more: &str) -> Obj {
        at(&self.save(&with(&obj! { "title" => title }, more)).unwrap(), "task").clone()
    }

    /// The task with these changes, from a page that saw this version of it; the whole answer.
    fn edit(&self, seen: &Obj, changes: &str) -> Result<Obj> {
        self.store().save(&obj! { "task" => with(seen, changes), "baseUpdatedAt" => string(seen, "updatedAt") })
    }

    fn edited(&self, seen: &Obj, changes: &str) -> Obj {
        at(&self.edit(seen, changes).unwrap(), "task").clone()
    }

    fn restore(&self, task: &Obj) -> Result<Obj> {
        self.store().save(&obj! { "task" => task.clone(), "restore" => true }).map(|answer| at(&answer, "task").clone())
    }

    fn remove(&self, seen: &Obj) -> Result<Obj> {
        self.store().remove(&obj! { "id" => string(seen, "id"), "baseUpdatedAt" => string(seen, "updatedAt") })
    }

    fn shift(&self, task: &Obj, status: &str, more: &str) -> Result<Obj> {
        self.store().move_task(&with(&obj! { "id" => string(task, "id"), "status" => status }, more))
    }

    fn find(&self, task: &Obj) -> Obj {
        self.found(task).unwrap()
    }

    fn found(&self, task: &Obj) -> Option<Obj> {
        self.tasks().into_iter().find(|other| other.get("id") == task.get("id"))
    }

    /// The titles in a column, one after the other.
    fn titles(&self, column: &str) -> String {
        self.tasks().iter().filter(|task| string(task, "status") == column).map(|task| string(task, "title")).collect()
    }

    fn all_titles(&self) -> String {
        self.tasks().iter().map(|task| string(task, "title")).collect()
    }

    /// Positions in every column are always 0, 1, 2 …, in the order the list gives them.
    #[track_caller]
    fn dense(&self) {
        for column in list(&self.list(), "columns") {
            let of_column = |task: &&Obj| task.get("status") == column.get("id");
            let positions: Vec<f64> = self.tasks().iter().filter(of_column).map(|task| task.get("position").unwrap().to_number()).collect();
            assert_eq!(positions, (0..positions.len()).map(|index| index as f64).collect::<Vec<_>>(), "{}", string(&column, "id"));
        }
    }
}


fn only(list: Vec<&Obj>) -> String {
    json::stringify(&Value::Arr(list.into_iter().map(|item| item.clone().into()).collect()))
}

#[test]
fn fields() {
    let s = Setup::new();
    assert_eq!(json::stringify_obj(&s.list()), format!(r#"{{"ok":true,"tasks":[],"columns":{SEEDED}}}"#));
    let answer = s.save(&object(r#"{"title":"  约验货\n时间 ","note":" 第一行\r\n第二行\t完 ","dueOn":"2024-06-10","dueTime":"09:30","repeat":"weekly","priority":2,"category":" 工作 ",
        "subtasks":[{"title":" 问工厂 "},{"id":"step-0002","title":"订车","done":true}]}"#)).unwrap();
    let first = at(&answer, "task");
    let (id, step) = (string(first, "id"), string(&list(first, "subtasks")[0], "id"));
    assert_eq!((id.len(), step.len()), (36, 36));
    assert_eq!(*first, object(&format!(r#"{{"id":"{id}","title":"约验货 时间","note":"第一行\n第二行 完","dueOn":"2024-06-10","dueTime":"09:30","repeat":"weekly","repeatOn":"","priority":2,"category":"工作",
        "subtasks":[{{"id":"{step}","title":"问工厂","done":false}},{{"id":"step-0002","title":"订车","done":true}}],"status":"todo","backTo":"","position":0,"doneAt":"",
        "createdAt":"2024-06-01T02:00:00.000Z","updatedAt":"2024-06-01T02:00:00.000Z"}}"#)));
    assert_eq!(list(&answer, "tasks"), std::slice::from_ref(first));
    assert_eq!(picked(&s.add("x", "{}"), "note dueOn dueTime repeat priority category subtasks status position"), r#"["","","","",0,"",[],"todo",1]"#);
    // 「重要」 from a page that does not know priorities yet; a priority wins over it. The old column follows for an older version.
    for (more, priority, important) in [(r#"{"important":true}"#, 3.0, 1.0), (r#"{"important":true,"priority":1}"#, 1.0, 0.0), (r#"{"priority":3}"#, 3.0, 1.0), (r#"{"important":"yes"}"#, 0.0, 0.0)] {
        let task = s.add("p", more);
        assert!(!task.has("important"));
        let row = s.db.get("SELECT important FROM my_tasks WHERE id = ?", &[(&string(&task, "id")).into()]).unwrap().unwrap();
        assert_eq!((task.get("priority"), row.get("important")), (Some(&Value::Num(priority)), Some(&Value::Num(important))), "{more}");
        s.remove(&task).unwrap();
    }

    for task in ["null", "[]"] {
        invalid(s.store().save(&obj! { "task" => value(task) }), "任务内容无效");
    }
    invalid(s.store().save(&Obj::new()), "任务内容无效");
    let long = |field: &str, length: usize| format!(r#"{{"{field}":"{}"}}"#, "长".repeat(length));
    for (more, message) in [
        (r#"{"title":" \n "}"#, "标题无效"),
        (r#"{"title":7}"#, "标题无效"),
        (r#"{"title":null}"#, "标题无效"),
        (&long("title", 201), "标题无效"),
        (&long("note", 2001), "备注无效"),
        (r#"{"note":{}}"#, "备注无效"),
        (&long("category", 21), "分类无效"),
        (r#"{"dueOn":"2024-02-30"}"#, "截止日无效"),
        (r#"{"dueOn":"0202-01-01"}"#, "截止日无效"),
        (r#"{"dueOn":20240610}"#, "截止日无效"),
        (r#"{"dueTime":"09:30"}"#, "定了时间要先定日期"),
        (r#"{"repeat":"daily"}"#, "重复的任务要先定日期"),
        (r#"{"status":"later"}"#, "状态无效"),
        (r#"{"id":"../x"}"#, "标识无效"),
    ] {
        invalid(s.save(&with(&object(r#"{"title":"a"}"#), more)), message);
    }
    let dated = object(r#"{"title":"a","dueOn":"2024-06-10"}"#);
    let each = |field: &str, values: &[&str], message: &str| {
        for value in values {
            invalid(s.save(&with(&dated, &format!(r#"{{"{field}":{value}}}"#))), message);
        }
    };
    each("dueTime", &[r#""24:00""#, r#""9:30""#, r#""09:60""#, r#""09:30:00""#, "930"], "时间无效");
    each("repeat", &[r#""hourly""#, r#""toString""#, r#"["daily"]"#], "重复无效");
    each("priority", &["4", "-1", "1.5", r#""2""#, "null"], "优先级无效");
    let (too_long, too_many) = (format!("[{}]", long("title", 201)), format!("[{}]", [r#"{"title":"s"}"#; 51].join(",")));
    each("subtasks", &[r#""s""#, "null", "{}", r#"["s"]"#, "[null]", "[{}]", r#"[{"title":" "}]"#, &too_long, r#"[{"title":"s","done":1}]"#, r#"[{"title":"s","id":"../x"}]"#,
        r#"[{"title":"s","id":"step-0001"},{"title":"t","id":"step-0001"}]"#, &too_many], "小步骤无效");

    // The limits themselves are fine, outer spaces do not count.
    let step = format!(r#"{{"title":"{}"}}"#, "长".repeat(200));
    let longest = s.add(&format!("{} ", "长".repeat(200)), &format!(r#"{{"note":"{}","category":"{} ","subtasks":[{}]}}"#, "长".repeat(2000), "长".repeat(20), vec![step; 50].join(",")));
    assert_eq!(["title", "note", "category"].map(|name| longest.get(name).unwrap().as_str().unwrap().len16()), [200, 2000, 20]);
    assert_eq!(list(&longest, "subtasks").len(), 50);
    assert_eq!(s.tasks().len(), 3, "a refused task writes nothing");
    MyTasks::prepare(&s.db).unwrap();
    assert_eq!(s.tasks().len(), 3, "opening an existing database keeps the rows");
}

#[test]
fn edit_delete_and_restore() {
    let s = Setup::new();
    let [a, b, c] = ["a", "b", "c"].map(|title| s.add(title, "{}"));
    assert!(string(&a, "updatedAt") < string(&b, "updatedAt") && string(&b, "updatedAt") < string(&c, "updatedAt"), "also inside one millisecond");
    // The place, and what the page says about it, stay out of an edit.
    let edited = s.edited(&a, r#"{"title":"A","position":2,"doneAt":"2020-01-01T00:00:00.000Z","createdAt":"2020-01-01T00:00:00.000Z"}"#);
    assert_eq!(picked(&edited, "title position doneAt createdAt"), format!(r#"["A",0,"","{}"]"#, string(&a, "createdAt")));
    assert!(string(&edited, "updatedAt") > string(&c, "updatedAt"));
    let conflict = |result: Result<Obj>| {
        let error = result.unwrap_err();
        assert_eq!((error.status, string(at(&error.details.unwrap(), "current"), "title").as_str()), (Some(409), "A"));
    };
    conflict(s.edit(&a, r#"{"title":"old"}"#));
    assert_eq!(s.titles("todo"), "Abc");
    // Without a status an edit keeps the one it has.
    let doing = s.add("d", r#"{"status":"doing"}"#);
    assert_eq!(string(&s.edited(&without(&doing, "status"), "{}"), "status"), "doing");

    // Delete needs the current version; the gap closes.
    assert_eq!(s.store().remove(&object(r#"{"id":"missing-id","baseUpdatedAt":"x"}"#)).unwrap_err().status, Some(404));
    assert_eq!(s.store().remove(&obj! { "id" => string(&b, "id") }).unwrap_err().status, Some(428));
    conflict(s.remove(&a));
    let removed = s.remove(&b).unwrap();
    assert_eq!((picked(&removed, "ok deleted").as_str(), at(&removed, "task"), list(&removed, "tasks").len()), ("[true,1]", &b, 3));
    assert_eq!(s.titles("todo"), "Ac");
    s.dense();
    assert_eq!(s.edit(&b, r#"{"title":"x"}"#).unwrap_err().status, Some(404), "editing a task deleted elsewhere");

    // Undo: same id, creation time and place; never over a task that is back already.
    wait(60_000);
    let back = s.restore(&b).unwrap();
    assert_eq!(picked(&back, "id createdAt position"), picked(&b, "id createdAt position"));
    assert!(string(&back, "updatedAt") > string(&b, "updatedAt"));
    assert_eq!(s.titles("todo"), "Abc");
    s.dense();
    assert_eq!(s.restore(&b).unwrap_err().status, Some(409));
    // A done one comes back with the time it was done.
    let done = s.add("e", r#"{"status":"done"}"#);
    s.remove(&done).unwrap();
    wait(60_000);
    let again = s.store().save(&obj! { "task" => done.clone(), "restore" => true, "baseUpdatedAt" => string(&done, "updatedAt") }).unwrap();
    assert_eq!(at(&again, "task").get("doneAt"), done.get("doneAt"));
    // With its steps, time and repeat; to the first column when its own is gone by then.
    let full = s.add("g", r#"{"status":"doing","dueOn":"2024-06-10","dueTime":"09:30","repeat":"daily","priority":3,"subtasks":[{"title":"s","done":true}]}"#);
    s.remove(&full).unwrap();
    let same = s.restore(&full).unwrap();
    assert_eq!(without(&same, "updatedAt"), without(&full, "updatedAt"));
    let gone = s.add("h", "{}");
    s.remove(&gone).unwrap();
    assert_eq!(string(&s.restore(&with(&gone, r#"{"status":"gone-column"}"#)).unwrap(), "status"), "todo");
    // Times that are not times are not taken over.
    let odd = s.restore(&object(r#"{"title":"f","status":"done","doneAt":"soon","createdAt":"soon"}"#)).unwrap();
    assert_eq!((string(&odd, "doneAt"), odd.get("createdAt")), (now(), odd.get("updatedAt")));
}

#[test]
fn moving() {
    let s = Setup::new();
    let [a, b, c, d] = ["a", "b", "c", "d"].map(|title| s.add(title, "{}"));
    s.add("x", r#"{"status":"doing"}"#);
    let shift = |task: &Obj, column: &str, index: i32| {
        assert_eq!(s.shift(task, column, &format!(r#"{{"index":{index}}}"#)).unwrap(), s.list());
        s.dense();
    };
    // Inside a column: index counts the other tasks. It is not an edit: an open drawer can still save.
    let versions = || {
        let mut versions: Vec<_> = s.tasks().iter().map(|task| picked(task, "id updatedAt")).collect();
        versions.sort();
        versions
    };
    let before = versions();
    for (task, index, expected) in [(&a, 2, "bcad"), (&d, 0, "dbca"), (&d, 99, "bcad"), (&a, -5, "abcd")] {
        shift(task, "todo", index);
        assert_eq!(s.titles("todo"), expected);
    }
    assert_eq!(versions(), before);
    // To another column, and back to the old place (undo).
    let version = string(&s.find(&b), "updatedAt");
    shift(&b, "doing", 0);
    assert_eq!((s.titles("todo").as_str(), s.titles("doing").as_str()), ("acd", "bx"));
    assert!(string(&s.find(&b), "updatedAt") > version, "another status is an edit");
    shift(&b, "todo", 1);
    assert_eq!((s.titles("todo").as_str(), s.titles("doing").as_str()), ("abcd", "x"));

    // Done: the time is set once, the index is not needed, leaving clears it.
    wait(1000);
    s.shift(&c, "done", "{}").unwrap();
    let done_at = now();
    assert_eq!(picked(&s.find(&c), "doneAt backTo"), format!(r#"["{done_at}","todo"]"#));
    wait(1000);
    shift(&a, "done", 5);
    assert_eq!(s.titles("done"), "ac", "newest first");
    wait(1000);
    shift(&c, "done", 0);
    assert_eq!((string(&s.find(&c), "doneAt"), s.titles("done").as_str()), (done_at, "ac"), "done again changes nothing");
    shift(&c, "todo", 0);
    assert_eq!((picked(&s.find(&c), "doneAt backTo").as_str(), s.titles("todo").as_str()), (r#"["",""]"#, "cbd"));

    invalid(s.shift(&a, "later", r#"{"index":0}"#), "状态无效");
    invalid(s.shift(&a, "todo", "{}"), "位置无效");
    invalid(s.shift(&a, "todo", r#"{"index":1.5}"#), "位置无效");
    invalid(s.store().move_task(&object(r#"{"status":"todo","index":0}"#)), "标识无效");
    refused(s.shift(&object(r#"{"id":"missing-id"}"#), "todo", r#"{"index":0}"#), 404, "这条任务不存在");

    // A save that changes the status goes to the end of the new column, with the same rule for doneAt.
    let save_status = |task: &Obj, column: &str| {
        let saved = s.edited(&s.find(task), &format!(r#"{{"status":"{column}"}}"#));
        s.dense();
        saved
    };
    assert_eq!(picked(&save_status(&c, "doing"), "position"), "[1]");
    assert_eq!((s.titles("todo").as_str(), s.titles("doing").as_str()), ("bd", "xc"));
    wait(1000);
    let finished = save_status(&b, "done");
    let done = format!(r#"["{}","todo"]"#, now());
    assert_eq!(picked(&finished, "doneAt backTo"), done);
    wait(1000);
    let retitled = s.edited(&finished, r#"{"title":"B","backTo":"doing"}"#);
    assert_eq!(picked(&retitled, "doneAt backTo"), done, "editing a done task keeps when it was done and where it was");
    s.remove(&retitled).unwrap();
    assert_eq!(string(&s.restore(&retitled).unwrap(), "backTo"), "todo", "and so does deleting it and undoing that");
    let reopened = save_status(&b, "todo");
    assert_eq!((picked(&reopened, "doneAt backTo").as_str(), s.titles("todo").as_str()), (r#"["",""]"#, "dB"));
    // The whole list: 待开始, 进行中, 已完成.
    assert_eq!(s.all_titles(), "dBxca");
}

const INSERT: &str = "INSERT OR REPLACE INTO my_tasks(id, title, note, due_on, category, important, status, position, done_at, created_at, updated_at) VALUES";

#[test]
fn rows_that_never_went_through_a_save() {
    let s = Setup::new();
    let good = s.add("a", "{}");
    // A restored backup: bad rows are left out, small faults are read as empty.
    s.db.exec(&format!("{INSERT}
        ('bad-title1', '  ', '', '', '', 0, 'todo', 0, '', '{OLD}', '{OLD}'), ('bad-time-1', 'b', '', '', '', 0, 'todo', 0, '', '{OLD}', 'zzz'),
        ('bad-time-2', 'b', '', '', '', 0, 'todo', 0, '', '2024', '{OLD}'), ('x', 'b', '', '', '', 0, 'todo', 0, '', '{OLD}', '{OLD}'),
        ('odd-row-01', 'c', '', 'soon', '', 5, 'todo', 7, '{OLD}', '{OLD}', '{OLD}'), ('odd-row-02', 'd', '', '', '', 0, 'done', 0, 'soon', '{OLD}', '{OLD}');
        UPDATE my_tasks SET due_time = '09:30', repeat = 'daily', priority = 9, subtasks = '[{{\"title\":', back_to = 'doing' WHERE id = 'odd-row-01';
        UPDATE my_tasks SET due_on = '2024-01-01', due_time = '9 Uhr', repeat = 'toString', priority = 2, subtasks = '[{{\"title\":\"\"}}]', back_to = 'gone-column' WHERE id = 'odd-row-02'")).unwrap();
    let odd: Vec<_> = s.tasks().iter().map(|task| picked(task, "id dueOn dueTime repeat priority subtasks backTo doneAt")).collect();
    assert_eq!(odd[1..], [r#"["odd-row-01","","","",0,[],"",""]"#.to_string(), format!(r#"["odd-row-02","2024-01-01","","",2,[],"","{OLD}"]"#)]);
    assert_eq!((odd.len(), s.tasks()[0].get("id")), (3, good.get("id")));
    // The next write puts the places in order again, and a bad row does not take one.
    s.add("e", "{}");
    assert_eq!(s.titles("todo"), "ace");
    s.dense();
    assert_eq!(s.shift(&object(r#"{"id":"bad-title1"}"#), "todo", r#"{"index":0}"#).unwrap_err().status, Some(404));
}

#[test]
fn at_most_5000() {
    let s = Setup::new();
    let good = s.add("a", "{}");
    s.db.exec("BEGIN").unwrap();
    for index in 1..4999 {
        s.db.exec(&format!("{INSERT}('filler-{index}', 'f', '', '', '', 0, 'done', 0, '{OLD}', '{OLD}', '{OLD}')")).unwrap();
    }
    s.db.exec("COMMIT").unwrap();
    let last = s.add("last", "{}");
    assert_eq!(s.tasks().len(), 5000);
    let full = "任务最多记 5000 条，删掉一些再记";
    invalid(s.save(&object(r#"{"title":"one more"}"#)), full);
    let daily = s.edited(&last, r#"{"dueOn":"2024-06-01","repeat":"daily"}"#);
    invalid(s.shift(&last, "done", "{}"), full);
    assert_eq!(s.find(&last), daily, "no room for the next occurrence: it stays open");
    assert_eq!(string(&s.edited(&daily, r#"{"title":"still edits"}"#), "title"), "still edits");
    s.remove(&good).unwrap();
    s.add("fits again", "{}");
}

#[test]
fn a_write_that_fails_half_way_leaves_nothing_behind() {
    let s = Setup::new();
    let [a, ..] = ["a", "b", "c"].map(|title| s.add(title, "{}"));
    s.db.exec("CREATE TRIGGER stop_it BEFORE UPDATE ON my_tasks WHEN NEW.position = 1 BEGIN SELECT RAISE(ABORT, 'disk trouble'); END").unwrap();
    assert!(s.shift(&a, "done", "{}").unwrap_err().message.to_string().contains("disk trouble"));
    assert_eq!((s.titles("todo").as_str(), s.titles("done").as_str()), ("abc", ""));
}

#[test]
fn the_table_of_the_first_version() {
    let s = Setup::new();
    s.db.exec(&format!("DROP TABLE my_tasks; DROP TABLE my_task_columns;
        CREATE TABLE my_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', due_on TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '',
          important INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, done_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        {INSERT}('old-row-01', 'a', 'n', '2024-01-05', '工作', 1, 'todo', 0, '', '{OLD}', '{OLD}'), ('old-row-02', 'b', '', '', '', 0, 'doing', 0, '', '{OLD}', '{OLD}'),
          ('old-row-03', 'c', '', '', '', 1, 'done', 0, '{OLD}', '{OLD}', '{OLD}')")).unwrap();
    MyTasks::prepare(&s.db).unwrap();
    assert_eq!(picked(&s.list(), "columns"), format!("[{SEEDED}]"));
    let common = format!(r#"{{"note":"","dueOn":"","category":"","doneAt":"","dueTime":"","repeat":"","repeatOn":"","subtasks":[],"backTo":"","position":0,"createdAt":"{OLD}","updatedAt":"{OLD}"}}"#);
    let expected = [
        r#"{"id":"old-row-01","title":"a","note":"n","dueOn":"2024-01-05","priority":3,"category":"工作","status":"todo"}"#.to_string(),
        r#"{"id":"old-row-02","title":"b","priority":0,"status":"doing"}"#.to_string(),
        format!(r#"{{"id":"old-row-03","title":"c","priority":3,"status":"done","doneAt":"{OLD}"}}"#),
    ];
    let tasks = s.tasks();
    for (task, expected) in tasks.iter().zip(expected) {
        assert_eq!(*task, with(&object(&common), &expected));
    }
    s.edited(&tasks[0], r#"{"priority":1}"#);
    s.store().save_column(&object(r#"{"column":{"id":"todo","name":"收集"}}"#)).unwrap();
    // The older app writes a row its own way (after a rollback), then this version opens the file again.
    s.db.exec(&format!("{INSERT}('old-row-02', 'b2', '', '', '', 1, 'doing', 0, '', '{OLD}', '{OLD}')")).unwrap();
    MyTasks::prepare(&s.db).unwrap();
    assert_eq!(s.tasks().iter().map(|task| picked(task, "title priority")).collect::<Vec<_>>(), [r#"["a",1]"#, r#"["b2",3]"#, r#"["c",3]"#], "a priority chosen since stays");
    assert_eq!(list(&s.list(), "columns").iter().map(|column| string(column, "name")).collect::<Vec<_>>(), ["收集", "进行中"], "the columns are filled in once");
}

#[test]
fn when_a_repeating_task_comes_next() {
    let s = Setup::new();
    for (repeat, due, today, next) in [
        ("daily", "2024-06-01", "2024-06-01", "2024-06-02"),
        ("daily", "2024-05-20", "2024-06-01", "2024-06-01"),
        ("daily", "2024-06-10", "2024-06-01", "2024-06-11"),
        ("daily", "2024-02-28", "2024-02-28", "2024-02-29"),
        ("weekdays", "2024-05-31", "2024-05-31", "2024-06-03"),
        ("weekdays", "2024-06-03", "2024-06-03", "2024-06-04"),
        ("weekdays", "2024-05-28", "2024-06-01", "2024-06-03"),
        ("weekdays", "2024-06-01", "2024-06-01", "2024-06-03"),
        ("weekly", "2024-06-01", "2024-06-01", "2024-06-08"),
        ("weekly", "2024-05-20", "2024-06-03", "2024-06-03"),
        ("weekly", "2024-05-20", "2024-06-04", "2024-06-10"),
        ("monthly", "2024-01-31", "2024-01-31", "2024-02-29"),
        ("monthly", "2023-01-31", "2023-02-01", "2023-02-28"),
        ("monthly", "2024-01-31", "2024-03-05", "2024-03-31"),
        ("monthly", "2023-12-15", "2023-12-15", "2024-01-15"),
        ("yearly", "2024-06-01", "2024-06-01", "2025-06-01"),
        ("yearly", "2024-02-29", "2024-02-29", "2025-02-28"),
        ("yearly", "2020-06-01", "2024-06-01", "2024-06-01"),
    ] {
        clock_to(today);
        let task = s.add("r", &format!(r#"{{"dueOn":"{due}","repeat":"{repeat}"}}"#));
        let spawned = at(&s.shift(&task, "done", "{}").unwrap(), "spawned").clone();
        assert_eq!(picked(&spawned, "dueOn repeat"), format!(r#"["{next}","{repeat}"]"#), "{repeat} from {due} on {today}");
        s.remove(&s.find(&task)).unwrap();
        s.remove(&spawned).unwrap();
    }
    // 23:30 UTC is the next morning in Shanghai: today is the local day.
    CLOCK.set(date::parse("2024-06-01T23:30:00.000Z").unwrap());
    let late = s.add("late", r#"{"dueOn":"2024-05-30","repeat":"daily"}"#);
    assert_eq!(string(at(&s.shift(&late, "done", "{}").unwrap(), "spawned"), "dueOn"), "2024-06-02");
    // No date is left before the last one the app takes.
    let far = s.add("far", r#"{"dueOn":"2100-06-01","repeat":"yearly"}"#);
    assert!(!s.shift(&far, "done", "{}").unwrap().has("spawned"));
}

#[test]
fn a_repeating_task_done_and_undone() {
    let s = Setup::new();
    s.add("a", r#"{"status":"doing"}"#);
    let task = s.add("b", r#"{"status":"doing","note":"n","dueOn":"2024-06-02","dueTime":"09:30","repeat":"weekly","priority":2,"category":"工作","subtasks":[{"title":"s1","done":true},{"title":"s2"}]}"#);
    s.add("c", r#"{"status":"doing"}"#);
    // The done one keeps everything but the repeat; the next one takes its place in its column, with its steps open again.
    let answer = s.shift(&task, "done", r#"{"index":0}"#).unwrap();
    assert_eq!((picked(&answer, "columns"), list(&answer, "tasks")), (format!("[{SEEDED}]"), s.tasks()));
    let first = s.find(&task);
    let version = string(&first, "updatedAt");
    assert_eq!(first, with(&task, &format!(r#"{{"repeat":"","status":"done","backTo":"doing","position":0,"doneAt":"{}","updatedAt":"{version}"}}"#, now())));
    let spawned = at(&answer, "spawned").clone();
    let ids = |task: &Obj| list(task, "subtasks").iter().map(|step| string(step, "id")).chain([string(task, "id")]).collect::<Vec<_>>();
    let [one, two, id] = ids(&spawned).try_into().unwrap();
    assert_eq!(spawned, with(&task, &format!(r#"{{"id":"{id}","dueOn":"2024-06-09","subtasks":[{{"id":"{one}","title":"s1","done":false}},{{"id":"{two}","title":"s2","done":false}}],"createdAt":"{version}","updatedAt":"{version}"}}"#)));
    let mut all = [ids(&task), ids(&spawned)].concat();
    all.sort();
    all.dedup();
    assert_eq!(all.len(), 6, "new ids, also for the steps");
    assert_eq!((s.titles("doing").as_str(), picked(&spawned, "position").as_str()), ("abc", "[1]"));
    s.dense();

    // Undo at once: the next one goes, the task repeats again in its old place.
    let undo = |task: &Obj, index: i32, spawn: &str| s.shift(task, "doing", &format!(r#"{{"index":{index},"undoSpawn":{spawn}}}"#)).unwrap();
    assert!(!undo(&task, 1, &format!("\"{id}\"")).has("spawned"));
    assert_eq!((s.titles("doing").as_str(), s.titles("done").as_str()), ("abc", ""));
    assert_eq!(without(&s.find(&task), "updatedAt"), without(&task, "updatedAt"));
    s.dense();

    // Done through a save (the drawer), with what the drawer changed; the next one was edited since, so undo leaves it alone.
    let saved = s.edit(&s.find(&task), r#"{"title":"B","status":"done"}"#).unwrap();
    assert_eq!(picked(at(&saved, "task"), "status repeat backTo"), r#"["done","","doing"]"#);
    assert_eq!((picked(at(&saved, "spawned"), "title position").as_str(), s.titles("doing").as_str()), (r#"["B",1]"#, "aBc"));
    let edited = s.edited(at(&saved, "spawned"), r#"{"title":"B2"}"#);
    undo(&task, 0, &format!("\"{}\"", string(&edited, "id")));
    assert_eq!((s.titles("doing").as_str(), picked(&s.find(&task), "repeat").as_str(), picked(&s.find(&edited), "repeat").as_str()), ("BaB2c", r#"[""]"#, r#"["weekly"]"#));
    // Without undoSpawn, or with one that is gone, the next one stays too.
    for spawn in ["null", "\"missing-id\"", "7"] {
        let next = at(&s.shift(&edited, "done", "{}").unwrap(), "spawned").clone();
        undo(&edited, 0, spawn);
        assert_eq!(only(vec![&s.find(&edited), &s.find(&next)]).matches(r#""repeat":"weekly""#).count(), 1);
        s.edited(&s.find(&edited), r#"{"repeat":"weekly"}"#);
    }
    // undoSpawn only means something when a done task is taken back.
    let plain = s.add("d", r#"{"dueOn":"2024-06-02","repeat":"daily"}"#);
    s.shift(&task, "todo", &format!(r#"{{"index":0,"undoSpawn":"{}"}}"#, string(&plain, "id"))).unwrap();
    assert!(s.found(&plain).is_some());
    // A task that does not repeat, or was written as done from the start, has no next one.
    assert!(!s.shift(&task, "done", "{}").unwrap().has("spawned"));
    assert!(!s.save(&object(r#"{"title":"e","status":"done","dueOn":"2024-06-02","repeat":"daily"}"#)).unwrap().has("spawned"));
    s.dense();
}

/// The day it falls on (repeatOn): short months do not lead it astray, and after one turn that was put off the next one still
/// counts from the day it had.
#[test]
fn the_day_a_task_repeats_from() {
    let s = Setup::new();
    let finish = |task: &Obj, today: &str| {
        clock_to(today);
        at(&s.shift(task, "done", "{}").unwrap(), "spawned").clone()
    };
    // Done on its day each time.
    let days = |task: Obj, count: usize| {
        let mut task = task;
        (0..count).map(|_| { task = finish(&task, &string(&task, "dueOn")); string(&task, "dueOn") }).collect::<Vec<_>>()
    };
    assert_eq!(days(s.add("31 号", r#"{"dueOn":"2026-10-31","repeat":"monthly"}"#), 6), ["2026-11-30", "2026-12-31", "2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30"]);
    assert_eq!(days(s.add("2 月 29 日", r#"{"dueOn":"2024-02-29","repeat":"yearly"}"#), 4), ["2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"]);
    // 「每月底」 written on 30 November: the page sends the day it means.
    assert_eq!(days(s.add("月底", r#"{"dueOn":"2026-11-30","repeat":"monthly","repeatOn":"2026-11-31"}"#), 3), ["2026-12-31", "2027-01-31", "2027-02-28"]);
    // Two months late: the next one is again the last day.
    let late = s.add("晚了", r#"{"dueOn":"2027-02-28","repeat":"monthly","repeatOn":"2027-02-31"}"#);
    assert_eq!(string(&finish(&late, "2027-04-05"), "dueOn"), "2027-04-30");

    // Every Monday, put off to Wednesday: the next one is a Monday again.
    let put_off = |task: &Obj, day: &str| {
        s.store().reschedule(&object(&format!(r#"{{"items":[{{"id":"{}","dueOn":"{day}"}}]}}"#, string(task, "id")))).unwrap();
        picked(&s.find(task), "dueOn repeat repeatOn")
    };
    let weekly = s.add("周一例会", r#"{"dueOn":"2026-12-21","repeat":"weekly"}"#);
    assert_eq!(put_off(&weekly, "2026-12-23"), r#"["2026-12-23","weekly","2026-12-21"]"#);
    assert_eq!(put_off(&weekly, "2026-12-24"), r#"["2026-12-24","weekly","2026-12-21"]"#, "moved twice, still the Monday it was");
    assert_eq!(put_off(&weekly, "2026-12-21"), r#"["2026-12-21","weekly",""]"#, "back on its day");
    put_off(&weekly, "2026-12-23");
    let next = finish(&weekly, "2026-12-23");
    assert_eq!(picked(&next, "dueOn repeatOn"), r#"["2026-12-28",""]"#);
    // Undo brings back the moved date and the day it repeats from.
    s.shift(&weekly, "todo", &format!(r#"{{"index":0,"undoSpawn":"{}"}}"#, string(&next, "id"))).unwrap();
    assert_eq!(picked(&s.find(&weekly), "dueOn repeat repeatOn"), r#"["2026-12-23","weekly","2026-12-21"]"#);
    // Moved past the next Monday: that one is not made up for. Moved ahead: the same Monday does not come twice.
    put_off(&weekly, "2026-12-30");
    assert_eq!(string(&finish(&weekly, "2026-12-28"), "dueOn"), "2027-01-04");
    let early = s.add("提前", r#"{"dueOn":"2026-12-28","repeat":"weekly"}"#);
    put_off(&early, "2026-12-25");
    assert_eq!(string(&finish(&early, "2026-12-25"), "dueOn"), "2027-01-04");
    let plain = s.add("不重复", r#"{"dueOn":"2026-12-21"}"#);
    assert_eq!(put_off(&plain, "2026-12-23"), r#"["2026-12-23","",""]"#, "only a repeating task has a day of its own");

    // A save without repeatOn (the form): it stays while the date and the repeat do; a new date or repeat counts from there.
    let form = |task: &Obj, changes: &str| string(&s.edited(&without(&s.find(task), "repeatOn"), changes), "repeatOn");
    let moved = s.add("改表单", r#"{"dueOn":"2026-12-28","repeat":"weekly"}"#);
    put_off(&moved, "2026-12-30");
    assert_eq!(form(&moved, r#"{"title":"改了标题"}"#), "2026-12-28");
    assert_eq!(form(&moved, r#"{"dueOn":"2026-12-31"}"#), "");
    assert_eq!(string(&finish(&moved, "2026-12-31"), "dueOn"), "2027-01-07");
    let monthly = s.add("换重复", r#"{"dueOn":"2027-02-28","repeat":"monthly","repeatOn":"2027-02-31"}"#);
    assert_eq!(form(&monthly, r#"{"repeat":"yearly"}"#), "");
    // With it (the right-click menu and undo send the whole task back) it is taken.
    let sent = s.add("整条送回", r#"{"dueOn":"2026-12-30","repeat":"weekly","repeatOn":"2026-12-28"}"#);
    assert_eq!(string(&s.edited(&sent, r#"{"priority":3}"#), "repeatOn"), "2026-12-28");
    let gone = s.find(&sent);
    s.remove(&gone).unwrap();
    assert_eq!(string(&s.restore(&gone).unwrap(), "repeatOn"), "2026-12-28");
    for day in [r#""soon""#, r#""2026-13-01""#, r#""2026-02-32""#, r#""2026-02-00""#, "5"] {
        invalid(s.save(&object(&format!(r#"{{"title":"x","dueOn":"2026-12-30","repeat":"monthly","repeatOn":{day}}}"#))), "重复无效");
    }
    // A stored one that is not a day is read as none.
    s.db.run("UPDATE my_tasks SET repeat_on = '2026-12' WHERE id = ?", &[(&string(&sent, "id")).into()]).unwrap();
    assert_eq!(string(&s.find(&sent), "repeatOn"), "");
}

#[test]
fn columns_of_the_board() {
    let s = Setup::new();
    let names = || list(&s.list(), "columns").iter().map(|column| string(column, "name")).collect::<Vec<_>>().join(" ");
    let first = || string(&list(&s.list(), "columns")[0], "id");
    let column = |text: &str| s.store().save_column(&object(text));
    let drop = |text: &str| s.store().remove_column(&object(text));
    // Add: at the end, or at an index.
    let answer = column(r#"{"column":{"name":" 等回复 "}}"#).unwrap();
    let waiting = at(&answer, "column").clone();
    let waiting_id = string(&waiting, "id");
    assert_eq!((waiting_id.len(), picked(&waiting, "name position").as_str(), picked(&answer, "ok tasks").as_str()), (36, r#"["等回复",2]"#, "[true,[]]"));
    assert_eq!(list(&answer, "columns")[2], waiting);
    assert_eq!(picked(at(&column(r#"{"column":{"name":"收集"},"index":0}"#).unwrap(), "column"), "position"), "[0]");
    assert_eq!(names(), "收集 待开始 进行中 等回复");
    // A new task without a status goes to the first column; the list follows the columns.
    s.add("d", r#"{"status":"doing"}"#);
    let t = s.add("t", r#"{"status":"todo"}"#);
    assert_eq!(string(&s.add("n", "{}"), "status"), first());
    assert_eq!(s.all_titles(), "ntd");
    // Rename keeps the place; an index moves it, kept inside the list.
    assert_eq!(*at(&column(r#"{"column":{"id":"doing","name":"在做"}}"#).unwrap(), "column"), object(r#"{"id":"doing","name":"在做","position":2}"#));
    column(r#"{"column":{"id":"doing","name":"在做"},"index":0}"#).unwrap();
    assert_eq!((names().as_str(), s.all_titles().as_str()), ("在做 收集 待开始 等回复", "dnt"));
    column(r#"{"column":{"id":"doing","name":"在做"},"index":99}"#).unwrap();
    assert_eq!(names(), "收集 待开始 等回复 在做");
    column(r#"{"column":{"id":"doing","name":"在做"},"index":-1}"#).unwrap();
    column(r#"{"column":{"id":"doing","name":"在做"},"index":1.5}"#).unwrap();
    assert_eq!(names(), "在做 收集 待开始 等回复");

    let long = format!(r#"{{"column":{{"name":"{}"}}}}"#, "长".repeat(13));
    for bad in ["{}", r#"{"column":{}}"#, r#"{"column":{"name":""}}"#, r#"{"column":{"name":" "}}"#, r#"{"column":{"name":7}}"#, &long] {
        invalid(column(bad), "列名无效");
    }
    for bad in [r#"{"column":{"name":"收集"}}"#, r#"{"column":{"name":" 待开始 "}}"#, r#"{"column":{"name":"已完成"}}"#, r#"{"column":{"id":"todo","name":"收集"}}"#] {
        invalid(column(bad), "已经有这一列了");
    }
    for id in ["done", "missing-id"] {
        refused(column(&format!(r#"{{"column":{{"id":"{id}","name":"x"}}}}"#)), 404, "这一列不存在");
        refused(drop(&format!(r#"{{"id":"{id}"}}"#)), 404, "这一列不存在");
    }
    for name in ["5", "6", "7", &"长".repeat(12)] {
        column(&format!(r#"{{"column":{{"name":"{name}"}}}}"#)).unwrap();
    }
    invalid(column(r#"{"column":{"name":"9"}}"#), "最多 8 列");
    assert_eq!(list(&column(r#"{"column":{"id":"todo","name":"先放着"}}"#).unwrap(), "columns").len(), 8, "renaming still works at the limit");

    // Delete: the tasks go to the end of the other column in their order, as an edit; done ones forget the column too.
    let [a, b, c] = ["a", "b", "c"].map(|title| s.add(title, r#"{"status":"todo"}"#));
    s.shift(&c, "todo", r#"{"index":0}"#).unwrap();
    s.shift(&a, "done", "{}").unwrap();
    let done = s.find(&a);
    invalid(drop(r#"{"id":"todo","moveTo":"todo"}"#), "要挪去的那一列不存在");
    invalid(drop(r#"{"id":"todo","moveTo":"done"}"#), "要挪去的那一列不存在");
    assert_eq!(s.titles("todo"), "ctb");
    let removed = drop(&format!(r#"{{"id":"todo","moveTo":"{waiting_id}"}}"#)).unwrap();
    assert_eq!(removed, s.list());
    let places: Vec<_> = list(&removed, "columns").iter().map(|column| column.get("position").unwrap().to_number()).collect();
    assert_eq!((s.titles(&waiting_id).as_str(), places), ("ctb", vec![0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0]));
    assert!(string(&s.find(&b), "updatedAt") > string(&b, "updatedAt") && s.find(&t) != t, "an open drawer notices");
    assert_eq!(s.find(&a), with(&done, &format!(r#"{{"backTo":"{waiting_id}"}}"#)));
    s.dense();
    invalid(s.shift(&b, "todo", r#"{"index":0}"#), "状态无效");
    // Without moveTo: the first one left.
    drop(&format!(r#"{{"id":"{waiting_id}"}}"#)).unwrap();
    assert_eq!(s.titles("doing"), "dctb");
    drop(r#"{"id":"doing"}"#).unwrap();
    assert_eq!(s.titles(&first()), "ndctb", "the first column itself can go");
    s.dense();
    for column in &list(&s.list(), "columns")[1..] {
        drop(&format!(r#"{{"id":"{}"}}"#, string(column, "id"))).unwrap();
    }
    let last = first();
    invalid(drop(&format!(r#"{{"id":"{last}"}}"#)), "至少留一列");
    assert_eq!(s.tasks().len(), 6, "no task is lost");

    // A row in a column that is not there is shown in the first one, and stays movable; a column without a name does not count.
    let id = string(&b, "id");
    s.db.run("UPDATE my_tasks SET status = 'gone-column' WHERE id = ?", &[(&id).into()]).unwrap();
    assert_eq!(string(&s.find(&b), "status"), last);
    s.shift(&b, &last, r#"{"index":0}"#).unwrap();
    assert_eq!(string(&s.db.get("SELECT status FROM my_tasks WHERE id = ?", &[(&id).into()]).unwrap().unwrap(), "status"), last);
    s.dense();
    s.db.exec("UPDATE my_task_columns SET name = ''").unwrap();
    MyTasks::prepare(&s.db).unwrap();
    assert_eq!((picked(&s.list(), "columns"), s.tasks().len()), (format!("[{SEEDED}]"), 6), "no usable column left: the two it started with");
}

#[test]
fn several_dates_at_once() {
    let s = Setup::new();
    let [a, b, c] = ["a", "b", "c"].map(|title| s.add(title, r#"{"dueOn":"2024-05-30","dueTime":"09:30","repeat":"daily"}"#));
    let ids = [&a, &b, &c].map(|task| string(task, "id"));
    wait(60_000);
    let item = |id: &str, due: &str| format!(r#"{{"id":"{id}","dueOn":{due}}}"#);
    let change = |items: &str| s.store().reschedule(&object(&format!(r#"{{"items":{items}}}"#)));
    let answer = change(&format!("[{},{}]", item(&ids[0], r#""2024-06-01""#), item(&ids[2], r#""2024-06-02""#))).unwrap();
    assert_eq!(answer, s.list());
    // Only the date and one version for all, and the day each repeats from.
    let expected = |task: &Obj, due: &str| with(task, &format!(r#"{{"dueOn":"{due}","repeatOn":"2024-05-30","updatedAt":"{}"}}"#, now()));
    assert_eq!([s.find(&a), s.find(&b), s.find(&c)], [expected(&a, "2024-06-01"), b.clone(), expected(&c, "2024-06-02")]);
    // All or nothing.
    let before = s.list();
    let good = item(&ids[1], r#""2024-06-01""#);
    refused(change(&format!("[{good},{}]", item("missing-id", r#""2024-06-01""#))), 404, "这条任务不存在");
    for due in [r#""""#, "null", r#""2024-02-30""#, r#""soon""#] {
        invalid(change(&format!("[{good},{}]", item(&ids[0], due))), "截止日无效");
    }
    invalid(change("[null]"), "标识无效");
    for items in ["null", "[]", "{}"] {
        invalid(change(items), "没有要改日期的任务");
    }
    let same = |count: usize| format!("[{}]", vec![item(&ids[0], r#""2024-06-05""#); count].join(","));
    invalid(change(&same(501)), "一次最多改 500 条");
    assert_eq!(s.list(), before);
    change(&same(500)).unwrap();
}

#[test]
fn renaming_a_category() {
    let s = Setup::new();
    let [a, b, c, d] = [("a", "工做"), ("b", "工作"), ("c", ""), ("d", "工做")].map(|(title, category)| s.add(title, &format!(r#"{{"category":"{category}","dueOn":"2024-06-10","priority":2}}"#)));
    s.shift(&d, "done", "{}").unwrap();
    let done = s.find(&d);
    wait(60_000);
    let rename = |from: &str, to: &str| s.store().rename_category(&object(&format!(r#"{{"from":{from},"to":{to}}}"#)));
    let changed = |from: &str, to: &str| picked(&rename(from, to).unwrap(), "changed");
    let answer = rename(r#""工做""#, r#"" 上班 ""#).unwrap();
    assert_eq!(answer, with(&s.list(), r#"{"changed":2}"#));
    // Every task of it, the done one too; only the category and one version for all.
    let expected = |task: &Obj| with(task, &format!(r#"{{"category":"上班","updatedAt":"{}"}}"#, now()));
    assert_eq!([&a, &b, &c, &d].map(|task| s.find(task)), [expected(&a), b.clone(), c.clone(), expected(&done)]);
    // Refused: nothing is written. '' is no category, so it cannot be renamed; a missing name does not clear anything.
    let before = s.list();
    for from in [r#""工做""#, r#""""#, "null", "5", "{}"] {
        refused(rename(from, r#""x""#), 404, "这个分类不存在");
    }
    let long = format!("\"{}\"", "长".repeat(21));
    for to in ["null", "5", "{}", &long] {
        invalid(rename(r#""上班""#, to), "分类无效");
    }
    invalid(s.store().rename_category(&object(r#"{"from":"上班"}"#)), "分类无效");
    assert_eq!(changed(r#""上班""#, r#""上班""#), "[0]");
    assert_eq!(s.list(), before, "the same name is not an edit");
    // Into one that is there: they become one.
    wait(60_000);
    assert_eq!(changed(r#""上班""#, r#""工作""#), "[2]");
    assert_eq!([&a, &b, &c, &d].map(|task| string(&s.find(task), "category")), ["工作", "工作", "", "工作"]);
    let longest = format!("\"{}\"", "长".repeat(20));
    assert_eq!(changed(r#""工作""#, &longest), "[3]");
    // '' (or only spaces) takes the category off; the tasks stay.
    assert_eq!(changed(&longest, r#"" ""#), "[3]");
    assert_eq!(s.tasks().iter().map(|task| string(task, "category")).collect::<Vec<_>>(), ["", "", "", ""]);
    // An open drawer of a renamed task must not save over it.
    assert_eq!(s.edit(&a, "{}").unwrap_err().status, Some(409));
}
