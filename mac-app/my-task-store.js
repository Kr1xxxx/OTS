'use strict';
const crypto = require('node:crypto');
const { fail, bounded, localDate, addMonths, isoDate, validDate, transaction } = require('./store-fields');

// 任务：Krix 自己记的任务（清单、看板、日历是同一批数据）。和「今日待办」（按订单算出来的）没有关系。
// 只在 my_tasks 和 my_task_columns 两张表里：订单、客户、导出导入、全局搜索、报表都不读；SQLite 备份带着它们。
// 任务的 status 是看板上一列的 id，或者固定的 'done'（已完成，不在列表里）。position 是在那一列里从 0 排起的位置，每次写完都重新
// 排成 0、1、2…；「已完成」按做完的时间倒着排，position 是 0。
const firstColumns = [{ id:'todo', name:'待开始' }, { id:'doing', name:'进行中' }];
const doneName = '已完成';
const maxColumns = 8;
const maxColumnName = 12;
const maxTasks = 5000;
const maxTitle = 200;
const maxNote = 2000;
const maxCategory = 20;
const maxSubtasks = 50;
const maxReschedule = 500;
const idPattern = /^[A-Za-z0-9-]{8,64}$/;
const columnIdPattern = /^[A-Za-z0-9-]{4,64}$/;
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
// 每种重复一步走多远；工作日就是每天走一步、跳过周六周日。
const repeats = { daily:[addDays, 1], weekdays:[addDays, 1], weekly:[addDays, 7], monthly:[addMonths, 1], yearly:[addMonths, 12] };

function addDays(text, days) {
  return new Date(Date.parse(`${text}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}
const isWeekend = text => [0, 6].includes(new Date(`${text}T00:00:00Z`).getUTCDay());
// repeatOn：这一次按重复本来轮到哪天，和截止日一样时是空的。两种不一样：只把这一次挪了几天（顺延、拖动），下一次还从原来的
// 日子数起；短的月份没有那一天，照样写着（2027-02-31，截止日是 2 月 28 日），下个月还是 31 号。
const validTurn = text => typeof text === 'string' && /^\d{4}-\d{2}-(0[1-9]|[12]\d|3[01])$/.test(text)
  && validDate(addMonths(text, 0)) && addMonths(text, 0).slice(0, 7) === text.slice(0, 7);
// 下一次：从这次轮到的日子往后走，走到这次的截止日之后、又不早于今天为止。每一步都从这次的日子数起，1 月 31 日隔过 2 月还是 3 月 31 日。
function nextTurn({ dueOn, repeat, repeatOn }, today) {
  const [step, size] = repeats[repeat];
  const from = repeatOn || dueOn;
  let date = '';
  for (let count = 1; date <= dueOn || date < today || (repeat === 'weekdays' && isWeekend(date)); count++) date = step(from, size * count);
  const turn = step === addMonths ? `${date.slice(0, 8)}${from.slice(8)}` : date;
  return { dueOn:date, repeatOn:turn === date ? '' : turn };
}

const blank = value => value === undefined || value === null || value === '';
// 先去掉首尾空白再量长度：末尾多一个空格不算超长。
function label(value, name, max, required) {
  return bounded(typeof value === 'string' ? value.trim() : value, name, max, required);
}
function cleanId(value, name = '标识') {
  if (blank(value)) return crypto.randomUUID();
  if (typeof value !== 'string' || !idPattern.test(value)) fail(`${name}无效`);
  return value;
}
// 备注可以分行：换行留着，别的控制字符换成空格。
function noteText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('备注无效');
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim();
  if (text.length > maxNote) fail('备注无效');
  return text;
}
function cleanSubtasks(input = []) {
  if (!Array.isArray(input) || input.length > maxSubtasks) fail('小步骤无效');
  const steps = input.map(step => {
    if (!step || typeof step !== 'object' || (step.done !== undefined && typeof step.done !== 'boolean')) fail('小步骤无效');
    return { id:cleanId(step.id, '小步骤'), title:label(step.title, '小步骤', maxTitle, true), done:step.done === true };
  });
  if (new Set(steps.map(step => step.id)).size !== steps.length) fail('小步骤无效');
  return steps;
}
const validPriority = value => Number.isInteger(value) && value >= 0 && value <= 3;
// status 不在这里查：它要对着现有的列看。
function cleanTask(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('任务内容无效');
  const dueOn = blank(input.dueOn) ? '' : isoDate(input.dueOn, '截止日');
  const dueTime = blank(input.dueTime) ? '' : input.dueTime;
  if (dueTime && (typeof dueTime !== 'string' || !timePattern.test(dueTime))) fail('时间无效');
  if (dueTime && !dueOn) fail('定了时间要先定日期');
  const repeat = blank(input.repeat) ? '' : input.repeat;
  if (repeat && (typeof repeat !== 'string' || !Object.hasOwn(repeats, repeat))) fail('重复无效');
  if (repeat && !dueOn) fail('重复的任务要先定日期');
  const repeatOn = blank(input.repeatOn) ? '' : input.repeatOn;
  if (repeatOn && !validTurn(repeatOn)) fail('重复无效');
  const priority = input.priority === undefined ? (input.important === true ? 3 : 0) : input.priority;
  if (!validPriority(priority)) fail('优先级无效');
  return {
    id:cleanId(input.id), title:label(input.title, '标题', maxTitle, true), note:noteText(input.note),
    dueOn, dueTime, repeat, repeatOn, priority, category:label(input.category, '分类', maxCategory, false), subtasks:cleanSubtasks(input.subtasks)
  };
}
// 页面和这里写的时间都是 toISOString 的样子；别的写法排序会乱，不认。
function validTime(text) {
  const at = typeof text === 'string' ? Date.parse(text) : NaN;
  return Number.isFinite(at) && new Date(at).toISOString() === text && text.length === 24;
}
function storedSubtasks(text) {
  try { return cleanSubtasks(JSON.parse(text)); } catch (_) { return []; }
}
// 行在保存时查过，但恢复的备份会带着自己的行：读出来再看一遍，坏的不给页面。所在的列已经没有了的，算在第一列。
function fromRow(row, columnIds) {
  if (!idPattern.test(row.id) || typeof row.title !== 'string' || !row.title.trim()) return null;
  if (!validTime(row.created_at) || !validTime(row.updated_at)) return null;
  const done = row.status === 'done';
  const dueOn = validDate(row.due_on) ? row.due_on : '';
  return {
    id:row.id, title:row.title, note:typeof row.note === 'string' ? row.note : '',
    dueOn, dueTime:dueOn && timePattern.test(row.due_time) ? row.due_time : '', repeat:dueOn && Object.hasOwn(repeats, row.repeat) ? row.repeat : '',
    repeatOn:dueOn && validTurn(row.repeat_on) ? row.repeat_on : '',
    priority:validPriority(row.priority) ? row.priority : 0, category:typeof row.category === 'string' ? row.category : '', subtasks:storedSubtasks(row.subtasks),
    status:done || columnIds.includes(row.status) ? row.status : columnIds[0], backTo:done && columnIds.includes(row.back_to) ? row.back_to : '',
    position:Number.isInteger(row.position) && row.position >= 0 ? row.position : 0,
    doneAt:!done ? '' : validTime(row.done_at) ? row.done_at : row.updated_at,
    createdAt:row.created_at, updatedAt:row.updated_at
  };
}
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const inColumn = (tasks, status) => tasks.filter(task => task.status === status);
// Puts item into list at index (kept inside the list); the end when there is no index.
const insertAt = (list, item, index = list.length) => list.splice(Math.min(Math.max(index, 0), list.length), 0, item);

// now：测试用的时钟，平时就是 Date.now。
function createMyTaskStore(db, { now = Date.now } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS my_tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      due_on TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      important INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      done_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS my_task_columns (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
  `);
  // V3.230 的表没有这几列（repeat_on 到 V3.237 都没有）：补上。新库也走这里，列的写法只有这一份。
  const existing = db.prepare('PRAGMA table_info(my_tasks)').all().map(column => column.name);
  Object.entries({
    due_time:"TEXT NOT NULL DEFAULT ''", repeat:"TEXT NOT NULL DEFAULT ''", priority:'INTEGER NOT NULL DEFAULT 0',
    subtasks:"TEXT NOT NULL DEFAULT '[]'", back_to:"TEXT NOT NULL DEFAULT ''", repeat_on:"TEXT NOT NULL DEFAULT ''"
  }).forEach(([name, type]) => { if (!existing.includes(name)) db.exec(`ALTER TABLE my_tasks ADD COLUMN ${name} ${type}`); });
  // 「重要」现在是优先级「高」。这一版写的行两边总是对得上，对不上的只能是 V3.230 写的（刚升级、恢复旧备份、退回旧版用过几天）。
  db.exec('UPDATE my_tasks SET priority = 3 WHERE important = 1 AND priority = 0');

  const write = operation => input => transaction(db, () => operation(input && typeof input === 'object' ? input : {}));
  const columns = () => db.prepare('SELECT id, name FROM my_task_columns ORDER BY position, id').all()
    .filter(row => columnIdPattern.test(row.id) && row.id !== 'done' && typeof row.name === 'string' && row.name.trim())
    .map((row, position) => ({ id:row.id, name:row.name, position }));
  const writeColumns = list => {
    db.exec('DELETE FROM my_task_columns');
    const insert = db.prepare('INSERT INTO my_task_columns(id, name, position) VALUES(?, ?, ?)');
    list.forEach((column, position) => insert.run(column.id, column.name, position));
  };
  if (!columns().length) write(() => writeColumns(firstColumns))();

  const all = () => {
    const order = [...columns().map(column => column.id), 'done'];
    return db.prepare('SELECT * FROM my_tasks').all().map(row => fromRow(row, order.slice(0, -1))).filter(Boolean).sort((a, b) =>
      order.indexOf(a.status) - order.indexOf(b.status)
      || (a.status === 'done' ? compareText(b.doneAt, a.doneAt) || compareText(b.updatedAt, a.updatedAt) : a.position - b.position)
      || compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id));
  };
  const answer = (more = {}) => ({ ok:true, ...more, tasks:all(), columns:columns() });
  const isColumn = value => columns().some(column => column.id === value);
  const statusOf = value => value === 'done' || isColumn(value) ? value : fail('状态无效');
  const taskIn = (tasks, value) => {
    const id = bounded(value, '标识', 64);
    return tasks.find(task => task.id === id) || fail('这条任务不存在', 404);
  };
  const checkRoom = tasks => { if (tasks.length >= maxTasks) fail(`任务最多记 ${maxTasks} 条，删掉一些再记`); };
  // Each write gets a time later than any stored one, so an edit made in another window is always noticed.
  const nextStamp = tasks => new Date(tasks.reduce((last, task) => Math.max(last, Date.parse(task.updatedAt) + 1), now())).toISOString();
  const put = task => db.prepare(`
    INSERT OR REPLACE INTO my_tasks(id, title, note, due_on, due_time, repeat, repeat_on, priority, important, category, subtasks, status, back_to, position, done_at, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(task.id, task.title, task.note, task.dueOn, task.dueTime, task.repeat, task.repeatOn, task.priority, task.priority === 3 ? 1 : 0, task.category, JSON.stringify(task.subtasks),
    task.status, task.backTo, task.position, task.doneAt, task.createdAt, task.updatedAt);
  const drop = id => db.prepare('DELETE FROM my_tasks WHERE id = ?').run(id);
  // Positions of one column become 0, 1, 2 …. updated_at stays: being pushed down a place is not an edit, and an
  // open drawer of that task must still save.
  const renumber = tasks => {
    const place = db.prepare('UPDATE my_tasks SET position = ? WHERE id = ?');
    tasks.forEach((task, index) => { if (task.position !== index) place.run(index, task.id); });
  };
  // Writes the task, puts it into its column at index (the end when there is none) and closes the gap where it came from.
  const settle = (task, index) => {
    put(task);
    const others = all().filter(other => other.id !== task.id);
    columns().forEach(({ id }) => {
      const tasks = inColumn(others, id);
      if (id === task.status) insertAt(tasks, task, index);
      renumber(tasks);
    });
  };
  // Writes a task whose status may have changed. Going from a column to done remembers the column, and a repeating
  // task leaves its next occurrence in its old place. Returns the id of that new task, or ''.
  const settleStatus = (previous, task, index) => {
    if (!previous || previous.status === 'done' || task.status !== 'done') { settle(task, index); return ''; }
    const finished = { ...task, backTo:previous.status };
    const next = task.repeat && nextTurn(task, localDate(new Date(now())));
    // Past the last date the app takes (2100) there is no next one.
    if (!next || !validDate(next.dueOn)) { settle(finished); return ''; }
    checkRoom(all());
    settle({ ...finished, repeat:'' });
    const id = crypto.randomUUID();
    settle({
      ...task, id, ...next, subtasks:task.subtasks.map(step => ({ id:crypto.randomUUID(), title:step.title, done:false })),
      status:previous.status, backTo:'', doneAt:'', createdAt:task.updatedAt
    }, previous.position);
    return id;
  };
  const withSpawned = (result, spawnedId) => spawnedId ? { ...result, spawned:taskIn(result.tasks, spawnedId) } : result;
  const conflict = task => {
    const error = new Error('这条任务在别处改过');
    error.status = 409;
    error.publicDetails = { current:task };
    throw error;
  };
  return {
    list:() => answer(),
    // input: { task, baseUpdatedAt?, restore? }. baseUpdatedAt = the version the page edited; restore = undo of a delete.
    save:write(input => {
      const clean = cleanTask(input.task);
      const restore = input.restore === true;
      const before = all();
      const previous = before.find(task => task.id === clean.id);
      if (previous && (restore || (typeof input.baseUpdatedAt === 'string' && previous.updatedAt !== input.baseUpdatedAt))) conflict(previous);
      if (!previous && typeof input.baseUpdatedAt === 'string' && !restore) fail('这条任务已在别处删除', 404);
      if (!previous) checkRoom(before);
      const stamp = nextStamp(before);
      const { status:wanted, position, backTo, doneAt, createdAt } = input.task;
      // The column of a deleted task may be gone by the time the delete is undone: the first one takes it.
      const status = wanted === undefined || (restore && wanted !== 'done' && !isColumn(wanted)) ? previous?.status || columns()[0].id : statusOf(wanted);
      const stays = previous?.status === status;
      // The form does not send repeatOn: while the date and the repeat are what they were, so is the day it falls on;
      // after a change of either it repeats from the new date.
      const sameTurn = previous && previous.dueOn === clean.dueOn && previous.repeat === clean.repeat;
      const repeatOn = input.task.repeatOn === undefined ? (sameTurn ? previous.repeatOn : '') : clean.repeatOn;
      // Undo of a delete brings back when it was written, when it was done, where it was before that and its old place.
      const kept = (value, fallback) => restore && validTime(value) ? value : fallback;
      const spawnedId = settleStatus(previous, {
        ...clean, repeatOn, status, position:stays ? previous.position : 0,
        backTo:status !== 'done' ? '' : stays ? previous.backTo : restore && isColumn(backTo) ? backTo : '',
        doneAt:status !== 'done' ? '' : stays ? previous.doneAt : kept(doneAt, new Date(now()).toISOString()),
        createdAt:previous?.createdAt || kept(createdAt, stamp), updatedAt:stamp
      }, stays ? previous.position : restore && Number.isInteger(position) ? position : undefined);
      const result = answer();
      return withSpawned({ ...result, task:taskIn(result.tasks, clean.id) }, spawnedId);
    }),
    // input: { id, status, index, undoSpawn? }. index counts the column's other tasks and is ignored for done. undoSpawn =
    // the next occurrence made when this task was done: untouched since, it goes away and this task repeats again.
    move:write(input => {
      const status = statusOf(input.status);
      if (status !== 'done' && !Number.isInteger(input.index)) fail('位置无效');
      const before = all();
      const previous = taskIn(before, input.id);
      const stays = previous.status === status;
      if (stays && status === 'done') return answer();
      const spawned = previous.status === 'done' && before.find(task => task.id === input.undoSpawn && task.id !== previous.id);
      const undo = spawned && spawned.repeat && spawned.updatedAt === spawned.createdAt;
      if (undo) drop(spawned.id);
      // Another place in the same column is not an edit either, so the version moves on only with the status.
      const spawnedId = settleStatus(previous, {
        ...previous, status, repeat:undo ? spawned.repeat : previous.repeat, position:0, backTo:'',
        doneAt:status === 'done' ? new Date(now()).toISOString() : '', updatedAt:stays ? previous.updatedAt : nextStamp(before)
      }, input.index);
      return withSpawned(answer(), spawnedId);
    }),
    remove:write(input => {
      const before = all();
      const task = taskIn(before, input.id);
      if (typeof input.baseUpdatedAt !== 'string') fail('请刷新后再删除', 428);
      if (task.updatedAt !== input.baseUpdatedAt) conflict(task);
      drop(task.id);
      if (task.status !== 'done') renumber(inColumn(before.filter(other => other.id !== task.id), task.status));
      return answer({ deleted:1, task });
    }),
    // input: { items:[{ id, dueOn }] }: new dates for several tasks at once, all or none. Of a repeating task only this
    // occurrence moves (see repeatOn).
    reschedule:write(input => {
      if (!Array.isArray(input.items) || !input.items.length) fail('没有要改日期的任务');
      if (input.items.length > maxReschedule) fail(`一次最多改 ${maxReschedule} 条`);
      const before = all();
      const updatedAt = nextStamp(before);
      input.items.forEach(item => {
        const task = taskIn(before, item?.id);
        const dueOn = isoDate(item?.dueOn, '截止日');
        const turn = task.repeat ? task.repeatOn || task.dueOn : '';
        put({ ...task, dueOn, repeatOn:turn === dueOn ? '' : turn, updatedAt });
      });
      return answer();
    }),
    // input: { from, to }. A category is only the text on its tasks: to = its new name (one that is already there merges the
    // two), '' takes it off them. A missing to is refused, so a bad request never clears a category.
    renameCategory:write(input => {
      const before = all();
      const tasks = input.from ? before.filter(task => task.category === input.from) : [];
      if (!tasks.length) fail('这个分类不存在', 404);
      if (typeof input.to !== 'string') fail('分类无效');
      const category = label(input.to, '分类', maxCategory, false);
      if (category === input.from) return answer({ changed:0 });
      const updatedAt = nextStamp(before);
      tasks.forEach(task => put({ ...task, category, updatedAt }));
      return answer({ changed:tasks.length });
    }),
    // input: { column:{ id?, name }, index? }. No id = a new column; with one = its new name, and its new place when index is given.
    saveColumn:write(input => {
      const { id, name:text } = input.column && typeof input.column === 'object' ? input.column : {};
      const name = label(text, '列名', maxColumnName, true);
      const list = columns();
      const from = blank(id) ? -1 : list.findIndex(column => column.id === id);
      if (!blank(id) && from < 0) fail('这一列不存在', 404);
      if (name === doneName || list.some((column, index) => column.name === name && index !== from)) fail('已经有这一列了');
      if (from < 0 && list.length >= maxColumns) fail(`最多 ${maxColumns} 列`);
      const column = { id:from < 0 ? crypto.randomUUID() : id, name };
      if (from >= 0) list.splice(from, 1);
      insertAt(list, column, Number.isInteger(input.index) ? input.index : from < 0 ? undefined : from);
      writeColumns(list);
      const result = answer();
      return { ...result, column:result.columns.find(other => other.id === column.id) };
    }),
    // input: { id, moveTo? }. Its tasks go to the end of moveTo (the first column left when there is none), in their order.
    removeColumn:write(input => {
      const list = columns();
      if (!list.some(column => column.id === input.id)) fail('这一列不存在', 404);
      const rest = list.filter(column => column.id !== input.id);
      if (!rest.length) fail('至少留一列');
      const moveTo = blank(input.moveTo) ? rest[0].id : input.moveTo;
      if (!rest.some(column => column.id === moveTo)) fail('要挪去的那一列不存在');
      const before = all();
      const updatedAt = nextStamp(before);
      const target = inColumn(before, moveTo);
      renumber(target);
      inColumn(before, input.id).forEach((task, index) => put({ ...task, status:moveTo, position:target.length + index, updatedAt }));
      db.prepare("UPDATE my_tasks SET back_to = ? WHERE status = 'done' AND back_to = ?").run(moveTo, input.id);
      writeColumns(rest);
      return answer();
    })
  };
}

module.exports = { createMyTaskStore };
