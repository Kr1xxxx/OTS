//! 任务: what Krix notes down for themselves; the list, the board and the calendar show the same tasks (my-task-store.js).
//! They have nothing to do with 今日待办, which is worked out from the orders. Only the tables my_tasks and my_task_columns
//! hold them: orders, customers, export, import and reports do not read them; SQLite backups carry them along.
//!
//! The status of a task is the id of a column of the board, or `done` (finished; not in the list). position is its place in
//! that column, counted from 0 and numbered anew after every write; finished ones are ordered by when they were done, and
//! their position is 0.
use crate::db::Db;
use crate::error::{Error, Result, http_error};
use crate::js::{JsStr, Maybe, Obj, Value, date, json, number};
use crate::store_fields::{
    Field, add_months, blank_out, bounded, fail, is_blank, iso_date, local_date_at, looks_like_date, optional, stored_date, text_of, transaction, valid_date,
    valid_id,
};
use crate::{node, obj};

const FIRST_COLUMNS: [(&str, &str); 2] = [("todo", "待开始"), ("doing", "进行中")];
const DONE: &str = "done";
const DONE_NAME: &str = "已完成";
const MAX_COLUMNS: usize = 8;
const MAX_COLUMN_NAME: usize = 12;
const MAX_TASKS: usize = 5000;
const MAX_TITLE: usize = 200;
const MAX_NOTE: usize = 2000;
const MAX_CATEGORY: usize = 20;
const MAX_SUBTASKS: usize = 50;
const MAX_RESCHEDULE: usize = 500;

const SCHEMA: &str = include_str!("sql/my_tasks.sql");

const REPEATS: [&str; 5] = ["daily", "weekdays", "weekly", "monthly", "yearly"];

/// `HH:MM`
fn is_time(text: &str) -> bool {
    crate::regex!(r"^([01]\d|2[0-3]):[0-5]\d$").find(text).is_some()
}

fn add_days(text: &str, days: i64) -> String {
    let at = date::parse_or_zero(&format!("{text}T00:00:00Z")) + days * date::DAY_MS;
    date::iso_string(at)[..10].into()
}

fn is_weekend(text: &str) -> bool {
    matches!(date::utc_fields(date::parse_or_zero(&format!("{text}T00:00:00Z"))).weekday, 0 | 6)
}

/// repeatOn: the day this occurrence is due by its repeat, empty when that is its date. The two differ when only this one was
/// moved by some days; the next one is still counted from the original day. A short month does not have that day, and it is
/// written all the same (2027-02-31, due on February 28): next month it is the 31st again.
fn valid_turn(text: &str) -> bool {
    looks_like_date(text) && (1..=31).contains(&text[8..].parse().unwrap_or(0)) && {
        let day = add_months(text, 0, 0);
        valid_date(&day) && day[..7] == text[..7]
    }
}

/// The next time: from the day it was due this time onward, until it is after its present date and not before today. Every
/// step is counted from this day, so after January 31, with February left out, comes March 31. Returns the date and the
/// repeatOn that goes with it.
fn next_turn(task: &Task, today: &str) -> (String, String) {
    let from = if task.repeat_on.is_empty() { &task.due_on } else { &task.repeat_on };
    let by_month = matches!(task.repeat.as_str(), "monthly" | "yearly");
    let mut date = String::new();
    let mut count = 1;
    while date <= task.due_on || *date < *today || (task.repeat == "weekdays" && is_weekend(&date)) {
        date = match task.repeat.as_str() {
            "monthly" => add_months(from, count, 0),
            "yearly" => add_months(from, 12 * count, 0),
            "weekly" => add_days(from, 7 * count),
            _ => add_days(from, count),
        };
        count += 1;
    }
    let turn = if by_month { format!("{}{}", &date[..8], &from[8..]) } else { date.clone() };
    let repeat_on = if turn == date { String::new() } else { turn };
    (date, repeat_on)
}

/// Blanks at the ends go before the length is measured: one blank too many is not too long.
fn trimmed(value: Field) -> Option<Value> {
    value.map(|value| value.as_str().map_or_else(|| value.clone(), |text| text.trim().into()))
}

fn clean_id(value: Field, name: &str) -> Result<String> {
    if is_blank(value) {
        return Ok(node::random_uuid());
    }
    text_of(value).filter(|id| valid_id(id, 8)).ok_or_else(|| http_error(400, format!("{name}无效")))
}

/// A note may have several lines: line breaks stay, other control characters become a blank.
fn note_text(value: Field) -> Result<JsStr> {
    let text = match value {
        None | Some(Value::Null) => return Ok(JsStr::new()),
        Some(Value::Str(text)) => text,
        _ => return fail("备注无效"),
    };
    let mut after_return = false;
    let lines = JsStr::from_units(text.units().filter_map(|unit| {
        let skip = after_return && unit == 10;
        after_return = unit == 13;
        (!skip).then_some(if unit == 13 { 10 } else { unit })
    }));
    let text = blank_out(&lines, |unit| (unit < 0x20 && unit != 10) || unit == 0x7f).trim();
    if text.len16() > MAX_NOTE { fail("备注无效") } else { Ok(text) }
}

#[derive(Clone)]
struct Step {
    id: String,
    title: JsStr,
    done: bool,
}

fn clean_subtasks(input: Field) -> Result<Vec<Step>> {
    let entries = match input {
        None => &[],
        Some(Value::Arr(entries)) if entries.len() <= MAX_SUBTASKS => entries.as_slice(),
        _ => return fail("小步骤无效"),
    };
    let mut steps: Vec<Step> = Vec::new();
    for entry in entries {
        let done = entry.get("done");
        if !matches!(entry, Value::Obj(_) | Value::Arr(_)) || done.is_some_and(|done| done.as_bool().is_none()) {
            return fail("小步骤无效");
        }
        let id = clean_id(entry.get("id"), "小步骤")?;
        let title = bounded(trimmed(entry.get("title")).as_ref(), "小步骤", MAX_TITLE)?;
        steps.push(Step { id, title, done: done == Some(&Value::Bool(true)) });
    }
    if steps.iter().enumerate().any(|(at, step)| steps[..at].iter().any(|other| other.id == step.id)) {
        return fail("小步骤无效");
    }
    Ok(steps)
}

fn steps_value(steps: &[Step]) -> Value {
    let steps = steps.iter().map(|step| Value::Obj(obj! { "id" => &step.id, "title" => &step.title, "done" => step.done }));
    steps.collect::<Vec<_>>().into()
}

fn valid_priority(value: Field) -> Option<f64> {
    value.and_then(Value::as_num).filter(|priority| number::is_integer(*priority) && (0.0..=3.0).contains(priority))
}

#[derive(Clone)]
struct Task {
    id: String,
    title: JsStr,
    note: JsStr,
    due_on: String,
    due_time: String,
    repeat: String,
    repeat_on: String,
    priority: f64,
    category: JsStr,
    subtasks: Vec<Step>,
    status: String,
    /// The column a finished task came from.
    back_to: String,
    position: f64,
    done_at: String,
    created_at: String,
    updated_at: String,
}

impl From<&Task> for Value {
    fn from(task: &Task) -> Value {
        Value::Obj(obj! {
            "id" => &task.id,
            "title" => &task.title,
            "note" => &task.note,
            "dueOn" => &task.due_on,
            "dueTime" => &task.due_time,
            "repeat" => &task.repeat,
            "repeatOn" => &task.repeat_on,
            "priority" => task.priority,
            "category" => &task.category,
            "subtasks" => steps_value(&task.subtasks),
            "status" => &task.status,
            "backTo" => &task.back_to,
            "position" => task.position,
            "doneAt" => &task.done_at,
            "createdAt" => &task.created_at,
            "updatedAt" => &task.updated_at,
        })
    }
}

/// Everything about a task but its place and its times, which `save` fills in; the status has to be looked up in the columns.
fn clean_task(input: Field) -> Result<Task> {
    let Some(Value::Obj(input)) = input else { return fail("任务内容无效") };
    let due_on = if is_blank(input.get("dueOn")) { String::new() } else { iso_date(input.get("dueOn"), "截止日")? };
    let text = |field: &str, valid: &dyn Fn(&str) -> bool, message: &str| -> Result<String> {
        if !input.get(field).truthy() {
            return Ok(String::new());
        }
        text_of(input.get(field)).filter(|text| valid(text)).ok_or_else(|| http_error(400, message))
    };
    let due_time = text("dueTime", &is_time, "时间无效")?;
    if !due_time.is_empty() && due_on.is_empty() {
        return fail("定了时间要先定日期");
    }
    let repeat = text("repeat", &|repeat| REPEATS.contains(&repeat), "重复无效")?;
    if !repeat.is_empty() && due_on.is_empty() {
        return fail("重复的任务要先定日期");
    }
    let repeat_on = text("repeatOn", &valid_turn, "重复无效")?;
    let priority = match input.get("priority") {
        None if input.get("important") == Some(&Value::Bool(true)) => 3.0,
        None => 0.0,
        given => valid_priority(given).ok_or_else(|| http_error(400, "优先级无效"))?,
    };
    Ok(Task {
        id: clean_id(input.get("id"), "标识")?,
        title: bounded(trimmed(input.get("title")).as_ref(), "标题", MAX_TITLE)?,
        note: note_text(input.get("note"))?,
        due_on,
        due_time,
        repeat,
        repeat_on,
        priority,
        category: optional(trimmed(input.get("category")).as_ref(), "分类", MAX_CATEGORY)?,
        subtasks: clean_subtasks(input.get("subtasks"))?,
        status: String::new(),
        back_to: String::new(),
        position: 0.0,
        done_at: String::new(),
        created_at: String::new(),
        updated_at: String::new(),
    })
}

/// A time as `toISOString` writes it, which is what the page and this server write; other forms would sort wrongly.
fn stored_time(value: Field) -> Option<String> {
    text_of(value).filter(|text| text.len() == 24 && date::parse(text).is_some_and(|at| date::iso_string(at) == *text))
}

/// Rows are checked when saved, but a restored backup brings its own: looked at again, and a broken one does not reach the
/// page. A task whose column is gone counts as being in the first.
fn from_row(row: &Obj, columns: &[Column]) -> Option<Task> {
    let id = text_of(row.get("id")).filter(|id| valid_id(id, 8))?;
    let title = row.get("title")?.as_str().filter(|title| !title.trim().is_empty())?.clone();
    let (created_at, updated_at) = (stored_time(row.get("created_at"))?, stored_time(row.get("updated_at"))?);
    let text = |name: &str| row.get(name).and_then(Value::as_str).cloned().unwrap_or_default();
    let column = |name: &str| text_of(row.get(name)).filter(|id| columns.iter().any(|column| column.id == *id));
    let due_on = stored_date(row.get("due_on"));
    let with_date = |name: &str, valid: &dyn Fn(&str) -> bool| text_of(row.get(name)).filter(|text| !due_on.is_empty() && valid(text)).unwrap_or_default();
    let done = text("status") == DONE;
    let subtasks = json::parse(&text("subtasks")).ok().and_then(|steps| clean_subtasks(Some(&steps)).ok());
    let position = row.get("position").and_then(Value::as_num).filter(|position| number::is_integer(*position) && *position >= 0.0);
    Some(Task {
        id,
        title,
        note: text("note"),
        due_time: with_date("due_time", &is_time),
        repeat: with_date("repeat", &|repeat| REPEATS.contains(&repeat)),
        repeat_on: with_date("repeat_on", &valid_turn),
        priority: valid_priority(row.get("priority")).unwrap_or(0.0),
        category: text("category"),
        subtasks: subtasks.unwrap_or_default(),
        status: if done { DONE.into() } else { column("status").unwrap_or_else(|| columns[0].id.clone()) },
        back_to: if done { column("back_to").unwrap_or_default() } else { String::new() },
        position: position.unwrap_or(0.0),
        done_at: if done { stored_time(row.get("done_at")).unwrap_or_else(|| updated_at.clone()) } else { String::new() },
        due_on,
        created_at,
        updated_at,
    })
}

#[derive(Clone)]
struct Column {
    id: String,
    name: JsStr,
}

fn columns_value(columns: &[Column]) -> Value {
    let columns = columns.iter().enumerate().map(|(position, column)| Value::Obj(obj! { "id" => &column.id, "name" => &column.name, "position" => position }));
    columns.collect::<Vec<_>>().into()
}

/// Puts an item into the list at an index (kept inside the list); at the end when there is none.
fn insert_at<T>(list: &mut Vec<T>, item: T, index: Option<f64>) {
    let end = list.len();
    list.insert(index.map_or(end, |index| index.max(0.0).min(end as f64) as usize), item);
}

fn whole_number(value: Field) -> Option<f64> {
    value.and_then(Value::as_num).filter(|index| number::is_integer(*index))
}

pub struct MyTasks<'a> {
    db: &'a Db,
    /// `Date.now`, or the clock of a test
    now: fn() -> i64,
}

fn conflict(task: &Task) -> Error {
    http_error(409, "这条任务在别处改过").details(obj! { "current" => Value::from(task) })
}

fn task_in<'t>(tasks: &'t [Task], value: Field) -> Result<&'t Task> {
    let id = bounded(value, "标识", 64)?;
    tasks.iter().find(|task| id == *task.id).ok_or_else(|| http_error(404, "这条任务不存在"))
}

fn check_room(tasks: &[Task]) -> Result<()> {
    if tasks.len() >= MAX_TASKS { fail(format!("任务最多记 {MAX_TASKS} 条，删掉一些再记")) } else { Ok(()) }
}

fn write_columns(db: &Db, columns: &[Column]) -> Result<()> {
    db.exec("DELETE FROM my_task_columns")?;
    for (position, column) in columns.iter().enumerate() {
        db.run("INSERT INTO my_task_columns(id, name, position) VALUES(?, ?, ?)", &[(&column.id).into(), (&column.name).into(), position.into()])?;
    }
    Ok(())
}

impl<'a> MyTasks<'a> {
    /// Makes the tables and brings older ones up to date. Once per open database.
    pub fn prepare(db: &Db) -> Result<()> {
        db.exec(SCHEMA)?;
        // The table of V3.230 has none of these (up to V3.237 no repeat_on). A new database gets them here as well, so that the
        // columns are written down once.
        db.add_missing_columns(
            "my_tasks",
            &[
                ("due_time", "TEXT NOT NULL DEFAULT ''"),
                ("repeat", "TEXT NOT NULL DEFAULT ''"),
                ("priority", "INTEGER NOT NULL DEFAULT 0"),
                ("subtasks", "TEXT NOT NULL DEFAULT '[]'"),
                ("back_to", "TEXT NOT NULL DEFAULT ''"),
                ("repeat_on", "TEXT NOT NULL DEFAULT ''"),
            ],
        )?;
        // 重要 is the highest priority now. Rows this version writes always agree; those that do not come from V3.230 (just
        // updated, an old backup restored, or some days back on the old version).
        db.exec("UPDATE my_tasks SET priority = 3 WHERE important = 1 AND priority = 0")?;
        let store = MyTasks::new(db);
        if store.columns()?.is_empty() {
            let columns = FIRST_COLUMNS.map(|(id, name)| Column { id: id.into(), name: name.into() });
            transaction(db, || write_columns(db, &columns))?;
        }
        Ok(())
    }

    /// The database has to be prepared.
    pub fn new(db: &'a Db) -> Self {
        MyTasks { db, now: date::now_ms }
    }

    pub fn with_clock(db: &'a Db, now: fn() -> i64) -> Self {
        MyTasks { db, now }
    }

    fn columns(&self) -> Result<Vec<Column>> {
        let rows = self.db.all("SELECT id, name FROM my_task_columns ORDER BY position, id", &[])?;
        let column = |row: &Obj| {
            let id = text_of(row.get("id")).filter(|id| valid_id(id, 4) && id != DONE)?;
            let name = row.get("name")?.as_str().filter(|name| !name.trim().is_empty())?.clone();
            Some(Column { id, name })
        };
        Ok(rows.iter().filter_map(column).collect())
    }

    fn all(&self) -> Result<Vec<Task>> {
        let columns = self.columns()?;
        if columns.is_empty() {
            return Err(Error::new("the board has no columns"));
        }
        let place = |task: &Task| columns.iter().position(|column| column.id == task.status).unwrap_or(columns.len());
        let mut tasks: Vec<Task> = self.db.all("SELECT * FROM my_tasks", &[])?.iter().filter_map(|row| from_row(row, &columns)).collect();
        tasks.sort_by(|a, b| {
            let within = if a.status == DONE {
                b.done_at.cmp(&a.done_at).then_with(|| b.updated_at.cmp(&a.updated_at))
            } else {
                a.position.total_cmp(&b.position)
            };
            place(a).cmp(&place(b)).then(within).then_with(|| a.created_at.cmp(&b.created_at)).then_with(|| a.id.cmp(&b.id))
        });
        Ok(tasks)
    }

    fn answer(&self, more: Obj) -> Result<Obj> {
        let mut answer = obj! { "ok" => true };
        for (name, value) in more.iter() {
            answer.set(name, value);
        }
        answer.set("tasks", self.all()?.iter().map(Value::from).collect::<Vec<_>>());
        answer.set("columns", columns_value(&self.columns()?));
        Ok(answer)
    }

    /// The id of a column.
    fn column_of(&self, value: Field) -> Result<Option<String>> {
        let id = text_of(value);
        Ok(self.columns()?.into_iter().map(|column| column.id).find(|column| Some(column) == id.as_ref()))
    }

    fn status_of(&self, value: Field) -> Result<String> {
        if text_of(value).as_deref() == Some(DONE) {
            return Ok(DONE.into());
        }
        self.column_of(value)?.ok_or_else(|| http_error(400, "状态无效"))
    }

    fn now_iso(&self) -> String {
        date::iso_string((self.now)())
    }

    /// Each write gets a time later than any stored one, so an edit made in another window is always noticed.
    fn next_stamp(&self, tasks: &[Task]) -> String {
        date::iso_string(tasks.iter().fold((self.now)(), |last, task| last.max(date::parse_or_zero(&task.updated_at) + 1)))
    }

    fn put(&self, task: &Task) -> Result<()> {
        self.db.run(
            "
    INSERT OR REPLACE INTO my_tasks(id, title, note, due_on, due_time, repeat, repeat_on, priority, important, category, subtasks, status, back_to, position, done_at, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ",
            &[
                (&task.id).into(),
                (&task.title).into(),
                (&task.note).into(),
                (&task.due_on).into(),
                (&task.due_time).into(),
                (&task.repeat).into(),
                (&task.repeat_on).into(),
                task.priority.into(),
                f64::from(task.priority == 3.0).into(),
                (&task.category).into(),
                (&json::stringify(&steps_value(&task.subtasks))).into(),
                (&task.status).into(),
                (&task.back_to).into(),
                task.position.into(),
                (&task.done_at).into(),
                (&task.created_at).into(),
                (&task.updated_at).into(),
            ],
        )?;
        Ok(())
    }

    fn drop(&self, id: &str) -> Result<()> {
        self.db.run("DELETE FROM my_tasks WHERE id = ?", &[id.into()]).map(|_| ())
    }

    /// Positions of one column become 0, 1, 2 …. updated_at stays: being pushed down a place is not an edit, and an open
    /// drawer of that task must still save.
    fn renumber<'t>(&self, tasks: impl IntoIterator<Item = &'t Task>) -> Result<()> {
        for (index, task) in tasks.into_iter().enumerate() {
            if task.position != index as f64 {
                self.db.run("UPDATE my_tasks SET position = ? WHERE id = ?", &[index.into(), (&task.id).into()])?;
            }
        }
        Ok(())
    }

    /// Writes the task, puts it into its column at index (the end when there is none) and closes the gap where it came from.
    fn settle(&self, task: &Task, index: Option<f64>) -> Result<()> {
        self.put(task)?;
        let others = self.all()?;
        for column in self.columns()? {
            let mut tasks: Vec<&Task> = others.iter().filter(|other| other.id != task.id && other.status == column.id).collect();
            if column.id == task.status {
                insert_at(&mut tasks, task, index);
            }
            self.renumber(tasks)?;
        }
        Ok(())
    }

    /// Writes a task whose status may have changed. Going from a column to done remembers the column, and a repeating task
    /// leaves its next occurrence in its old place. Returns the id of that new task.
    fn settle_status(&self, previous: Option<&Task>, task: Task, index: Option<f64>) -> Result<Option<String>> {
        let Some(previous) = previous.filter(|previous| previous.status != DONE && task.status == DONE) else {
            return self.settle(&task, index).map(|()| None);
        };
        let finished = Task { back_to: previous.status.clone(), ..task.clone() };
        let next = (!task.repeat.is_empty()).then(|| next_turn(&task, &local_date_at((self.now)())));
        // Past the last date the app takes (2100) there is no next one.
        let Some((due_on, repeat_on)) = next.filter(|(due_on, _)| valid_date(due_on)) else {
            return self.settle(&finished, None).map(|()| None);
        };
        check_room(&self.all()?)?;
        self.settle(&Task { repeat: String::new(), ..finished }, None)?;
        let id = node::random_uuid();
        let spawned = Task {
            id: id.clone(),
            due_on,
            repeat_on,
            subtasks: task.subtasks.iter().map(|step| Step { id: node::random_uuid(), title: step.title.clone(), done: false }).collect(),
            status: previous.status.clone(),
            back_to: String::new(),
            done_at: String::new(),
            created_at: task.updated_at.clone(),
            ..task
        };
        self.settle(&spawned, Some(previous.position))?;
        Ok(Some(id))
    }

    fn with_spawned(&self, mut answer: Obj, spawned: Option<String>) -> Result<Obj> {
        if let Some(id) = spawned {
            answer.set("spawned", Value::from(task_in(&self.all()?, Some(&id.into()))?));
        }
        Ok(answer)
    }

    pub fn list(&self) -> Result<Obj> {
        self.answer(Obj::new())
    }

    /// input: { task, baseUpdatedAt?, restore? }. baseUpdatedAt: the version the page edited. restore: undo of a delete.
    pub fn save(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let clean = clean_task(input.get("task"))?;
            let restore = input.get("restore") == Some(&Value::Bool(true));
            let base = input.get("baseUpdatedAt").and_then(Value::as_str);
            let before = self.all()?;
            let previous = before.iter().find(|task| task.id == clean.id);
            match previous {
                Some(task) if restore || base.is_some_and(|base| *base != *task.updated_at) => return Err(conflict(task)),
                None if base.is_some() && !restore => return Err(http_error(404, "这条任务已在别处删除")),
                None => check_room(&before)?,
                _ => {}
            }
            let stamp = self.next_stamp(&before);
            let given = |name: &str| input.get("task").and_then(|task| task.get(name));
            let wanted = given("status");
            // The column of a deleted task may be gone by the time the delete is undone: the first one takes it.
            let lost = restore && text_of(wanted).as_deref() != Some(DONE) && self.column_of(wanted)?.is_none();
            let status = if wanted.is_none() || lost {
                previous.map_or_else(|| Ok(self.columns()?[0].id.clone()), |task| Ok::<_, Error>(task.status.clone()))?
            } else {
                self.status_of(wanted)?
            };
            let stays = previous.filter(|task| task.status == status);
            // The form does not send repeatOn: while the date and the repeat are what they were, so is the day it falls on; after
            // a change of either it repeats from the new date.
            let same_turn = previous.filter(|task| task.due_on == clean.due_on && task.repeat == clean.repeat);
            let repeat_on = if given("repeatOn").is_some() { clean.repeat_on.clone() } else { same_turn.map(|task| task.repeat_on.clone()).unwrap_or_default() };
            // Undo of a delete brings back when it was written, when it was done, where it was before that and its old place.
            let kept = |name: &str| stored_time(given(name)).filter(|_| restore);
            let done = status == DONE;
            let back_to = match stays {
                _ if !done => String::new(),
                Some(task) => task.back_to.clone(),
                None if restore => self.column_of(given("backTo"))?.unwrap_or_default(),
                None => String::new(),
            };
            let done_at = match stays {
                _ if !done => String::new(),
                Some(task) => task.done_at.clone(),
                None => kept("doneAt").unwrap_or_else(|| self.now_iso()),
            };
            let index = stays.map(|task| task.position).or(whole_number(given("position")).filter(|_| restore));
            let task = Task {
                repeat_on,
                status,
                position: stays.map_or(0.0, |task| task.position),
                back_to,
                done_at,
                created_at: previous.map(|task| task.created_at.clone()).or(kept("createdAt")).unwrap_or_else(|| stamp.clone()),
                updated_at: stamp,
                ..clean
            };
            let id = Value::from(&task.id);
            let spawned = self.settle_status(previous, task, index)?;
            let mut answer = self.answer(Obj::new())?;
            answer.set("task", Value::from(task_in(&self.all()?, Some(&id))?));
            self.with_spawned(answer, spawned)
        })
    }

    /// input: { id, status, index, undoSpawn? }. index counts the column's other tasks and is ignored for done. undoSpawn: the
    /// next occurrence made when this task was done; untouched since, it goes away and this task repeats again.
    pub fn move_task(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let status = self.status_of(input.get("status"))?;
            let index = whole_number(input.get("index"));
            if status != DONE && index.is_none() {
                return fail("位置无效");
            }
            let before = self.all()?;
            let previous = task_in(&before, input.get("id"))?;
            let stays = previous.status == status;
            if stays && status == DONE {
                return self.answer(Obj::new());
            }
            let spawned = text_of(input.get("undoSpawn")).filter(|_| previous.status == DONE);
            let undo = before.iter().find(|task| Some(&task.id) == spawned.as_ref() && task.id != previous.id);
            let undo = undo.filter(|task| !task.repeat.is_empty() && task.updated_at == task.created_at);
            if let Some(task) = undo {
                self.drop(&task.id)?;
            }
            // Another place in the same column is not an edit either, so the version moves on only with the status.
            let task = Task {
                repeat: undo.unwrap_or(previous).repeat.clone(),
                position: 0.0,
                back_to: String::new(),
                done_at: if status == DONE { self.now_iso() } else { String::new() },
                updated_at: if stays { previous.updated_at.clone() } else { self.next_stamp(&before) },
                status,
                ..previous.clone()
            };
            let spawned = self.settle_status(Some(previous), task, index)?;
            self.with_spawned(self.answer(Obj::new())?, spawned)
        })
    }

    pub fn remove(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let before = self.all()?;
            let task = task_in(&before, input.get("id"))?;
            let Some(base) = input.get("baseUpdatedAt").and_then(Value::as_str) else { return Err(http_error(428, "请刷新后再删除")) };
            if *base != *task.updated_at {
                return Err(conflict(task));
            }
            self.drop(&task.id)?;
            if task.status != DONE {
                self.renumber(before.iter().filter(|other| other.id != task.id && other.status == task.status))?;
            }
            self.answer(obj! { "deleted" => 1, "task" => Value::from(task) })
        })
    }

    /// input: { items:[{ id, dueOn }] }: new dates for several tasks at once, all or none. Of a repeating task only this
    /// occurrence moves (see valid_turn).
    pub fn reschedule(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let items = input.get("items").and_then(Value::as_arr).unwrap_or_default();
            if items.is_empty() {
                return fail("没有要改日期的任务");
            }
            if items.len() > MAX_RESCHEDULE {
                return fail(format!("一次最多改 {MAX_RESCHEDULE} 条"));
            }
            let before = self.all()?;
            let updated_at = self.next_stamp(&before);
            for item in items {
                let task = task_in(&before, item.get("id"))?;
                let due_on = iso_date(item.get("dueOn"), "截止日")?;
                let turn = match task {
                    Task { repeat, .. } if repeat.is_empty() => String::new(),
                    Task { repeat_on, due_on, .. } => if repeat_on.is_empty() { due_on } else { repeat_on }.clone(),
                };
                let repeat_on = if turn == due_on { String::new() } else { turn };
                self.put(&Task { due_on, repeat_on, updated_at: updated_at.clone(), ..task.clone() })?;
            }
            self.answer(Obj::new())
        })
    }

    /// input: { from, to }. A category is only the text on its tasks: to = its new name (one that is already there merges the
    /// two), '' takes it off them. A missing to is refused, so a bad request never clears a category.
    pub fn rename_category(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let before = self.all()?;
            let from = input.get("from").or_none().and_then(Value::as_str);
            let tasks: Vec<&Task> = before.iter().filter(|task| Some(&task.category) == from).collect();
            if tasks.is_empty() {
                return Err(http_error(404, "这个分类不存在"));
            }
            if input.get("to").and_then(Value::as_str).is_none() {
                return fail("分类无效");
            }
            let category = optional(trimmed(input.get("to")).as_ref(), "分类", MAX_CATEGORY)?;
            if Some(&category) == from {
                return self.answer(obj! { "changed" => 0 });
            }
            let updated_at = self.next_stamp(&before);
            for task in &tasks {
                self.put(&Task { category: category.clone(), updated_at: updated_at.clone(), ..(*task).clone() })?;
            }
            self.answer(obj! { "changed" => tasks.len() })
        })
    }

    /// input: { column:{ id?, name }, index? }. No id: a new column. With one: its new name, and its new place when index is
    /// given.
    pub fn save_column(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let given = |name: &str| input.get("column").and_then(|column| column.get(name));
            let name = bounded(trimmed(given("name")).as_ref(), "列名", MAX_COLUMN_NAME)?;
            let mut columns = self.columns()?;
            let new = is_blank(given("id"));
            let from = if new { None } else { text_of(given("id")).and_then(|id| columns.iter().position(|column| column.id == id)) };
            if !new && from.is_none() {
                return Err(http_error(404, "这一列不存在"));
            }
            if name == *DONE_NAME || columns.iter().enumerate().any(|(index, column)| column.name == name && Some(index) != from) {
                return fail("已经有这一列了");
            }
            if new && columns.len() >= MAX_COLUMNS {
                return fail(format!("最多 {MAX_COLUMNS} 列"));
            }
            let id = from.map_or_else(node::random_uuid, |from| columns.remove(from).id);
            insert_at(&mut columns, Column { id: id.clone(), name }, whole_number(input.get("index")).or(from.map(|from| from as f64)));
            write_columns(self.db, &columns)?;
            let mut answer = self.answer(Obj::new())?;
            let column = answer.get("columns").and_then(Value::as_arr).and_then(|columns| columns.iter().find(|column| column.get("id") == Some(&(&id).into())));
            if let Some(column) = column.cloned() {
                answer.set("column", column);
            }
            Ok(answer)
        })
    }

    /// input: { id, moveTo? }. Its tasks go to the end of moveTo (the first column left when there is none), in their order.
    pub fn remove_column(&self, input: &Obj) -> Result<Obj> {
        transaction(self.db, || {
            let Some(id) = self.column_of(input.get("id"))? else { return Err(http_error(404, "这一列不存在")) };
            let rest: Vec<Column> = self.columns()?.into_iter().filter(|column| column.id != id).collect();
            let Some(first) = rest.first() else { return fail("至少留一列") };
            let move_to = if is_blank(input.get("moveTo")) { Some(first.id.clone()) } else { text_of(input.get("moveTo")) };
            let Some(move_to) = move_to.filter(|to| rest.iter().any(|column| column.id == *to)) else { return fail("要挪去的那一列不存在") };
            let before = self.all()?;
            let updated_at = self.next_stamp(&before);
            let target: Vec<&Task> = before.iter().filter(|task| task.status == move_to).collect();
            self.renumber(target.iter().copied())?;
            for (index, task) in before.iter().filter(|task| task.status == id).enumerate() {
                let position = (target.len() + index) as f64;
                self.put(&Task { status: move_to.clone(), position, updated_at: updated_at.clone(), ..task.clone() })?;
            }
            self.db.run("UPDATE my_tasks SET back_to = ? WHERE status = 'done' AND back_to = ?", &[(&move_to).into(), (&id).into()])?;
            write_columns(self.db, &rest)?;
            self.answer(Obj::new())
        })
    }
}
