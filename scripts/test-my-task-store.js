#!/usr/bin/env node
// 任务（Krix 自己记的）的存储（mac-app/my-task-store.js）：校验、增改删、撤销删除、别处改过、栏内和栏间移动后重新排位置、
// 做完的时间、清单的顺序、条数上限、恢复的备份里的坏行、V3.230 的旧表、重复的任务做完接下一次和撤销、每次轮到哪天、看板的列、一起改日期、分类改名
// （时钟是假的，不看今天几号）；和真服务器上的 /api/my-tasks 接口：
// 令牌和 JSON 检查、增改移删、409 带着现在的内容、不进订单数据、备份里有它、恢复备份后读到的是备份里的任务。
process.env.TZ = 'Asia/Shanghai';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { createMyTaskStore } = require('../mac-app/my-task-store');

const serverFile = path.resolve(__dirname, '..', 'mac-app', 'server.js');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-order-my-task-test-'));
const port = require('./helpers/free-port').freePortSync();
const baseUrl = `http://127.0.0.1:${port}`;
const apiToken = `my-task-test-${process.pid}`;
const instanceNonce = `my-task-instance-${process.pid}`;
let child = null;

const invalid = (fn, message) => assert.throws(fn, error => error.status === 400 && error.message === message, message);
const status = (code, message) => error => error.status === code && (!message || error.message === message);
const seeded = [{ id:'todo', name:'待开始', position:0 }, { id:'doing', name:'进行中', position:1 }];
const start = Date.parse('2024-06-01T02:00:00.000Z');

function setup() {
  const db = new DatabaseSync(':memory:');
  const clock = { at:start };
  const store = createMyTaskStore(db, { now:() => clock.at });
  const add = (title, more = {}) => store.save({ task:{ title, ...more } }).task;
  const titles = (column, tasks = store.list().tasks) => tasks.filter(task => task.status === column).map(task => task.title).join('');
  // Positions in every column are always 0, 1, 2 …, in the order the list gives them.
  const dense = () => store.list().columns.forEach(({ id }) => {
    const positions = store.list().tasks.filter(task => task.status === id).map(task => task.position);
    assert.deepEqual(positions, positions.map((_, index) => index), `${id} positions`);
  });
  const find = id => store.list().tasks.find(task => task.id === id);
  return { db, clock, store, add, titles, dense, find };
}

function fields() {
  const { store, db } = setup();
  assert.deepEqual(store.list(), { ok:true, tasks:[], columns:seeded });
  const first = store.save({ task:{ title:'  约验货\n时间 ', note:' 第一行\r\n第二行\t完 ', dueOn:'2024-06-10', dueTime:'09:30', repeat:'weekly', priority:2, category:' 工作 ', subtasks:[{ title:' 问工厂 ' }, { id:'step-0002', title:'订车', done:true }] } });
  assert.match(first.task.id, /^[0-9a-f-]{36}$/);
  assert.match(first.task.subtasks[0].id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(first.task, {
    id:first.task.id, title:'约验货 时间', note:'第一行\n第二行 完', dueOn:'2024-06-10', dueTime:'09:30', repeat:'weekly', repeatOn:'', priority:2, category:'工作',
    subtasks:[{ id:first.task.subtasks[0].id, title:'问工厂', done:false }, { id:'step-0002', title:'订车', done:true }], status:'todo', backTo:'', position:0, doneAt:'',
    createdAt:'2024-06-01T02:00:00.000Z', updatedAt:'2024-06-01T02:00:00.000Z'
  });
  assert.deepEqual(first.tasks, [first.task]);
  const plain = store.save({ task:{ title:'x' } }).task;
  assert.deepEqual([plain.note, plain.dueOn, plain.dueTime, plain.repeat, plain.priority, plain.category, plain.subtasks, plain.status, plain.position], ['', '', '', '', 0, '', [], 'todo', 1]);
  // 「重要」 from a page that does not know priorities yet; a priority wins over it. The old column follows for an older app version.
  const priorities = [{ important:true }, { important:true, priority:1 }, { priority:3 }, { important:'yes' }].map(more => store.save({ task:{ title:'p', ...more } }).task);
  assert.deepEqual(priorities.map(task => task.priority), [3, 1, 3, 0]);
  assert.ok(!('important' in priorities[0]));
  assert.deepEqual(priorities.map(task => db.prepare('SELECT important FROM my_tasks WHERE id = ?').get(task.id).important), [1, 0, 1, 0]);
  priorities.forEach(task => store.remove({ id:task.id, baseUpdatedAt:task.updatedAt }));

  const bad = (task, message) => invalid(() => store.save({ task }), message);
  bad(undefined, '任务内容无效');
  bad([], '任务内容无效');
  invalid(() => store.save(), '任务内容无效');
  invalid(() => store.save(null), '任务内容无效');
  bad({}, '标题无效');
  bad({ title:' \n ' }, '标题无效');
  bad({ title:7 }, '标题无效');
  bad({ title:'长'.repeat(201) }, '标题无效');
  bad({ title:'a', note:'长'.repeat(2001) }, '备注无效');
  bad({ title:'a', note:{} }, '备注无效');
  bad({ title:'a', category:'长'.repeat(21) }, '分类无效');
  bad({ title:'a', dueOn:'2024-02-30' }, '截止日无效');
  bad({ title:'a', dueOn:'0202-01-01' }, '截止日无效');
  bad({ title:'a', dueOn:20240610 }, '截止日无效');
  for (const dueTime of ['24:00', '9:30', '09:60', '09:30:00', 930]) bad({ title:'a', dueOn:'2024-06-10', dueTime }, '时间无效');
  bad({ title:'a', dueTime:'09:30' }, '定了时间要先定日期');
  bad({ title:'a', repeat:'daily' }, '重复的任务要先定日期');
  for (const repeat of ['hourly', 'toString', ['daily']]) bad({ title:'a', dueOn:'2024-06-10', repeat }, '重复无效');
  for (const priority of [4, -1, 1.5, '2', null]) bad({ title:'a', priority }, '优先级无效');
  const step = { title:'s' };
  for (const subtasks of ['s', null, {}, ['s'], [null], [{}], [{ title:' ' }], [{ title:'长'.repeat(201) }], [{ title:'s', done:1 }], [{ title:'s', id:'../x' }],
    [{ title:'s', id:'step-0001' }, { title:'t', id:'step-0001' }], Array(51).fill(step)]) bad({ title:'a', subtasks }, '小步骤无效');
  bad({ title:'a', status:'later' }, '状态无效');
  bad({ title:'a', id:'../x' }, '标识无效');
  const longest = store.save({ task:{ title:`${'长'.repeat(200)} `, note:'长'.repeat(2000), category:`${'长'.repeat(20)} `, subtasks:Array(50).fill({ title:'长'.repeat(200) }) } }).task;
  assert.deepEqual([longest.title.length, longest.note.length, longest.category.length, longest.subtasks.length], [200, 2000, 20, 50], 'the limits themselves are fine, outer spaces do not count');
  assert.equal(store.list().tasks.length, 3, 'a refused task writes nothing');
  assert.equal(createMyTaskStore(db).list().tasks.length, 3, 'opening an existing database keeps the rows');
  db.close();
}

function editDeleteRestore() {
  const { store, add, titles, dense, clock, db } = setup();
  const [a, b, c] = ['a', 'b', 'c'].map(title => add(title));
  assert.ok(a.updatedAt < b.updatedAt && b.updatedAt < c.updatedAt, 'every write moves the version on, also inside one millisecond');

  // Edit with the version the page saw. The place, and what the page says about it, stay out of it.
  const edited = store.save({ task:{ ...a, title:'A', position:2, doneAt:'2020-01-01T00:00:00.000Z', createdAt:'2020-01-01T00:00:00.000Z' }, baseUpdatedAt:a.updatedAt }).task;
  assert.deepEqual([edited.title, edited.position, edited.doneAt, edited.createdAt], ['A', 0, '', a.createdAt]);
  assert.ok(edited.updatedAt > c.updatedAt);
  assert.throws(() => store.save({ task:{ ...a, title:'old' }, baseUpdatedAt:a.updatedAt }), error => status(409)(error) && error.publicDetails.current.title === 'A');
  assert.equal(titles('todo'), 'Abc');
  // Without a status an edit keeps the one it has.
  const doing = add('d', { status:'doing' });
  assert.equal(store.save({ task:{ id:doing.id, title:'D' }, baseUpdatedAt:doing.updatedAt }).task.status, 'doing');

  // Delete needs the current version; the gap closes.
  assert.throws(() => store.remove({ id:'missing-id', baseUpdatedAt:'x' }), status(404));
  assert.throws(() => store.remove({ id:b.id }), status(428));
  assert.throws(() => store.remove({ id:a.id, baseUpdatedAt:a.updatedAt }), error => status(409)(error) && error.publicDetails.current.title === 'A');
  const removed = store.remove({ id:b.id, baseUpdatedAt:b.updatedAt });
  assert.deepEqual([removed.ok, removed.deleted, removed.task, removed.tasks.length], [true, 1, b, 3]);
  assert.equal(titles('todo'), 'Ac');
  dense();
  assert.throws(() => store.save({ task:{ ...b, title:'x' }, baseUpdatedAt:b.updatedAt }), status(404), 'editing a task deleted elsewhere');

  // Undo: same id, creation time and place; never over a task that is back already.
  clock.at += 60000;
  const back = store.save({ task:removed.task, restore:true }).task;
  assert.deepEqual([back.id, back.createdAt, back.position], [b.id, b.createdAt, 1]);
  assert.ok(back.updatedAt > b.updatedAt);
  assert.equal(titles('todo'), 'Abc');
  dense();
  assert.throws(() => store.save({ task:removed.task, restore:true }), status(409));
  // A done one comes back with the time it was done.
  const done = add('e', { status:'done' });
  store.remove({ id:done.id, baseUpdatedAt:done.updatedAt });
  clock.at += 60000;
  assert.equal(store.save({ task:done, restore:true, baseUpdatedAt:done.updatedAt }).task.doneAt, done.doneAt);
  // With its steps, time and repeat; to the first column when its own is gone by then.
  const full = add('g', { status:'doing', dueOn:'2024-06-10', dueTime:'09:30', repeat:'daily', priority:3, subtasks:[{ title:'s', done:true }] });
  store.remove({ id:full.id, baseUpdatedAt:full.updatedAt });
  const same = store.save({ task:full, restore:true }).task;
  assert.deepEqual(same, { ...full, updatedAt:same.updatedAt });
  const gone = add('h');
  store.remove({ id:gone.id, baseUpdatedAt:gone.updatedAt });
  assert.equal(store.save({ task:{ ...gone, status:'gone-column' }, restore:true }).task.status, 'todo');
  // Times that are not times are not taken over.
  const odd = store.save({ task:{ title:'f', status:'done', doneAt:'soon', createdAt:'soon' }, restore:true }).task;
  assert.deepEqual([odd.doneAt, odd.createdAt], [new Date(clock.at).toISOString(), odd.updatedAt]);
  db.close();
}

function moving() {
  const { store, add, titles, dense, clock, db } = setup();
  const id = Object.fromEntries(['a', 'b', 'c', 'd'].map(title => [title, add(title).id]));
  id.x = add('x', { status:'doing' }).id;
  const move = (title, column, index) => { assert.deepEqual(store.move({ id:id[title], status:column, index }), store.list()); dense(); };
  const find = title => store.list().tasks.find(task => task.id === id[title]);

  // Inside a column: index counts the other tasks.
  const versions = () => store.list().tasks.map(task => [task.id, task.updatedAt]).sort();
  const before = versions();
  move('a', 'todo', 2);
  assert.equal(titles('todo'), 'bcad');
  move('d', 'todo', 0);
  assert.equal(titles('todo'), 'dbca');
  move('d', 'todo', 99);
  assert.equal(titles('todo'), 'bcad');
  move('a', 'todo', -5);
  assert.equal(titles('todo'), 'abcd');
  assert.deepEqual(versions(), before, 'another place in the column is not an edit: an open drawer can still save');

  // To another column, and back to the old place (undo).
  const version = find('b').updatedAt;
  move('b', 'doing', 0);
  assert.deepEqual([titles('todo'), titles('doing')], ['acd', 'bx']);
  assert.ok(find('b').updatedAt > version, 'another status is an edit');
  move('b', 'todo', 1);
  assert.deepEqual([titles('todo'), titles('doing')], ['abcd', 'x']);

  // Done: the time is set once, the index is not needed, leaving clears it.
  clock.at += 1000;
  store.move({ id:id.c, status:'done' });
  assert.deepEqual([find('c').doneAt, find('c').backTo], [new Date(clock.at).toISOString(), 'todo']);
  clock.at += 1000;
  move('a', 'done', 5);
  assert.equal(titles('done'), 'ac', 'newest first');
  const doneAt = find('c').doneAt;
  clock.at += 1000;
  move('c', 'done', 0);
  assert.deepEqual([find('c').doneAt, titles('done')], [doneAt, 'ac'], 'done again changes nothing');
  move('c', 'todo', 0);
  assert.deepEqual([find('c').doneAt, find('c').backTo, titles('todo')], ['', '', 'cbd']);

  invalid(() => store.move({ id:id.a, status:'later', index:0 }), '状态无效');
  invalid(() => store.move({ id:id.a, status:'todo' }), '位置无效');
  invalid(() => store.move({ id:id.a, status:'todo', index:1.5 }), '位置无效');
  invalid(() => store.move({ status:'todo', index:0 }), '标识无效');
  assert.throws(() => store.move({ id:'missing-id', status:'todo', index:0 }), status(404, '这条任务不存在'));

  // A save that changes the status goes to the end of the new column, with the same rule for doneAt.
  const saveStatus = (title, column) => { const task = find(title); const saved = store.save({ task:{ ...task, status:column }, baseUpdatedAt:task.updatedAt }).task; dense(); return saved; };
  assert.equal(saveStatus('c', 'doing').position, 1);
  assert.deepEqual([titles('todo'), titles('doing')], ['bd', 'xc']);
  clock.at += 1000;
  const finished = saveStatus('b', 'done');
  assert.deepEqual([finished.doneAt, finished.backTo], [new Date(clock.at).toISOString(), 'todo']);
  clock.at += 1000;
  const retitled = store.save({ task:{ ...finished, title:'B', backTo:'doing' }, baseUpdatedAt:finished.updatedAt }).task;
  assert.deepEqual([retitled.doneAt, retitled.backTo], [finished.doneAt, 'todo'], 'editing a done task keeps when it was done and where it was');
  store.remove({ id:retitled.id, baseUpdatedAt:retitled.updatedAt });
  assert.equal(store.save({ task:retitled, restore:true }).task.backTo, 'todo', 'and so does deleting it and undoing that');
  const reopened = saveStatus('b', 'todo');
  assert.deepEqual([reopened.doneAt, reopened.backTo, titles('todo')], ['', '', 'dB']);

  // The whole list: 待开始, 进行中, 已完成.
  assert.deepEqual(store.list().tasks.map(task => task.title), ['d', 'B', 'x', 'c', 'a']);
  db.close();
}

function capAndBadRows() {
  const { store, db, add, titles, dense } = setup();
  const good = add('a');
  const insert = db.prepare(`INSERT INTO my_tasks(id, title, note, due_on, category, important, status, position, done_at, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const at = '2024-01-01T00:00:00.000Z';
  // A restored backup brings rows that never went through save(): bad ones are left out, small faults are read as empty.
  insert.run('bad-title1', '  ', '', '', '', 0, 'todo', 0, '', at, at);
  insert.run('bad-time-1', 'b', '', '', '', 0, 'todo', 0, '', at, 'zzz');
  insert.run('bad-time-2', 'b', '', '', '', 0, 'todo', 0, '', '2024', at);
  insert.run('x', 'b', '', '', '', 0, 'todo', 0, '', at, at);
  insert.run('odd-row-01', 'c', '', 'soon', '', 5, 'todo', 7, at, at, at);
  insert.run('odd-row-02', 'd', '', '', '', 0, 'done', 0, 'soon', at, at);
  const set = db.prepare('UPDATE my_tasks SET due_on = ?, due_time = ?, repeat = ?, priority = ?, subtasks = ?, back_to = ? WHERE id = ?');
  set.run('soon', '09:30', 'daily', 9, '[{"title":', 'doing', 'odd-row-01');
  set.run('2024-01-01', '9 Uhr', 'toString', 2, '[{"title":""}]', 'gone-column', 'odd-row-02');
  const tasks = store.list().tasks;
  assert.deepEqual(tasks.map(task => task.id), [good.id, 'odd-row-01', 'odd-row-02']);
  const odd = task => [task.dueOn, task.dueTime, task.repeat, task.priority, task.subtasks, task.backTo, task.doneAt];
  assert.deepEqual(odd(tasks[1]), ['', '', '', 0, [], '', ''], 'no date, no time and no repeat');
  assert.deepEqual(odd(tasks[2]), ['2024-01-01', '', '', 2, [], '', at]);
  // The next write puts the places in order again, and a bad row does not take one.
  add('e');
  assert.equal(titles('todo'), 'ace');
  dense();
  assert.throws(() => store.move({ id:'bad-title1', status:'todo', index:0 }), status(404));

  db.exec('BEGIN');
  for (let index = store.list().tasks.length; index < 4999; index++) insert.run(`filler-${index}`, 'f', '', '', '', 0, 'done', 0, at, at, at);
  db.exec('COMMIT');
  const last = add('last');
  assert.equal(store.list().tasks.length, 5000);
  invalid(() => add('one more'), '任务最多记 5000 条，删掉一些再记');
  const daily = store.save({ task:{ ...last, dueOn:'2024-06-01', repeat:'daily' }, baseUpdatedAt:last.updatedAt }).task;
  invalid(() => store.move({ id:last.id, status:'done' }), '任务最多记 5000 条，删掉一些再记');
  assert.deepEqual(store.list().tasks.find(task => task.id === last.id), daily, 'no room for the next occurrence: it stays open');
  assert.equal(store.save({ task:{ ...last, title:'still edits' }, baseUpdatedAt:daily.updatedAt }).task.title, 'still edits');
  store.remove({ id:good.id, baseUpdatedAt:good.updatedAt });
  assert.equal(add('fits again').title, 'fits again');
  db.close();
}

function failedWrite() {
  // A write that fails half way leaves nothing behind.
  const { db, store, add, titles } = setup();
  const [a] = ['a', 'b', 'c'].map(title => add(title));
  db.exec("CREATE TRIGGER stop_it BEFORE UPDATE ON my_tasks WHEN NEW.position = 1 BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
  assert.throws(() => store.move({ id:a.id, status:'done' }), /disk trouble/);
  assert.equal(titles('todo'), 'abc');
  assert.equal(titles('done'), '');
  db.close();
}

function oldTable() {
  // The table as V3.230 made it, with rows; the same file opened twice.
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE my_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', due_on TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '',
    important INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, done_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  const at = '2024-01-01T00:00:00.000Z';
  const insert = db.prepare('INSERT OR REPLACE INTO my_tasks(id, title, note, due_on, category, important, status, position, done_at, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run('old-row-01', 'a', 'n', '2024-01-05', '工作', 1, 'todo', 0, '', at, at);
  insert.run('old-row-02', 'b', '', '', '', 0, 'doing', 0, '', at, at);
  insert.run('old-row-03', 'c', '', '', '', 1, 'done', 0, at, at, at);
  const store = createMyTaskStore(db, { now:() => start });
  const { tasks, columns } = store.list();
  assert.deepEqual(columns, seeded);
  const common = { dueTime:'', repeat:'', repeatOn:'', subtasks:[], backTo:'', position:0, createdAt:at, updatedAt:at };
  assert.deepEqual(tasks, [
    { ...common, id:'old-row-01', title:'a', note:'n', dueOn:'2024-01-05', priority:3, category:'工作', status:'todo', doneAt:'' },
    { ...common, id:'old-row-02', title:'b', note:'', dueOn:'', priority:0, category:'', status:'doing', doneAt:'' },
    { ...common, id:'old-row-03', title:'c', note:'', dueOn:'', priority:3, category:'', status:'done', doneAt:at }
  ]);
  store.save({ task:{ ...tasks[0], priority:1 }, baseUpdatedAt:at });
  store.saveColumn({ column:{ id:'todo', name:'收集' } });
  // The older app writes a row its own way (after a rollback), then this version opens the file again.
  insert.run('old-row-02', 'b2', '', '', '', 1, 'doing', 0, '', at, at);
  const again = createMyTaskStore(db).list();
  assert.deepEqual(again.tasks.map(task => [task.title, task.priority]), [['a', 1], ['b2', 3], ['c', 3]], 'a priority chosen since stays');
  assert.deepEqual(again.columns.map(column => column.name), ['收集', '进行中'], 'the columns are filled in once');
  db.close();
}

function repeating() {
  const { store, db, add, titles, dense, clock, find } = setup();
  // [repeat, due, today, next]. Today is the local day: 02:00 UTC is 10:00 in Shanghai.
  for (const [repeat, dueOn, today, next] of [
    ['daily', '2024-06-01', '2024-06-01', '2024-06-02'],
    ['daily', '2024-05-20', '2024-06-01', '2024-06-01'],
    ['daily', '2024-06-10', '2024-06-01', '2024-06-11'],
    ['daily', '2024-02-28', '2024-02-28', '2024-02-29'],
    ['weekdays', '2024-05-31', '2024-05-31', '2024-06-03'],
    ['weekdays', '2024-06-03', '2024-06-03', '2024-06-04'],
    ['weekdays', '2024-05-28', '2024-06-01', '2024-06-03'],
    ['weekdays', '2024-06-01', '2024-06-01', '2024-06-03'],
    ['weekly', '2024-06-01', '2024-06-01', '2024-06-08'],
    ['weekly', '2024-05-20', '2024-06-03', '2024-06-03'],
    ['weekly', '2024-05-20', '2024-06-04', '2024-06-10'],
    ['monthly', '2024-01-31', '2024-01-31', '2024-02-29'],
    ['monthly', '2023-01-31', '2023-02-01', '2023-02-28'],
    ['monthly', '2024-01-31', '2024-03-05', '2024-03-31'],
    ['monthly', '2023-12-15', '2023-12-15', '2024-01-15'],
    ['yearly', '2024-06-01', '2024-06-01', '2025-06-01'],
    ['yearly', '2024-02-29', '2024-02-29', '2025-02-28'],
    ['yearly', '2020-06-01', '2024-06-01', '2024-06-01']
  ]) {
    clock.at = Date.parse(`${today}T02:00:00.000Z`);
    const task = add('r', { dueOn, repeat });
    const { spawned } = store.move({ id:task.id, status:'done' });
    assert.deepEqual([spawned.dueOn, spawned.repeat], [next, repeat], `${repeat} from ${dueOn} on ${today}`);
    [find(task.id), spawned].forEach(({ id, updatedAt }) => store.remove({ id, baseUpdatedAt:updatedAt }));
  }
  // 23:30 UTC is the next morning in Shanghai.
  clock.at = Date.parse('2024-06-01T23:30:00.000Z');
  const late = add('late', { dueOn:'2024-05-30', repeat:'daily' });
  assert.equal(store.move({ id:late.id, status:'done' }).spawned.dueOn, '2024-06-02', 'today is the local day');
  // No date is left before the last one the app takes.
  const far = add('far', { dueOn:'2100-06-01', repeat:'yearly' });
  assert.equal('spawned' in store.move({ id:far.id, status:'done' }), false);
  store.list().tasks.forEach(({ id, updatedAt }) => store.remove({ id, baseUpdatedAt:updatedAt }));

  // The done one keeps everything but the repeat; the next one takes its place in its column, with its steps open again.
  add('a', { status:'doing' });
  const task = add('b', { status:'doing', note:'n', dueOn:'2024-06-02', dueTime:'09:30', repeat:'weekly', priority:2, category:'工作', subtasks:[{ title:'s1', done:true }, { title:'s2' }] });
  add('c', { status:'doing' });
  const done = store.move({ id:task.id, status:'done', index:0 });
  assert.deepEqual(done.columns, seeded);
  assert.deepEqual(done.tasks, store.list().tasks);
  const first = find(task.id);
  assert.deepEqual(first, { ...task, repeat:'', status:'done', backTo:'doing', position:0, doneAt:new Date(clock.at).toISOString(), updatedAt:first.updatedAt });
  const { spawned } = done;
  assert.deepEqual(spawned, {
    ...task, id:spawned.id, dueOn:'2024-06-09', subtasks:[{ id:spawned.subtasks[0].id, title:'s1', done:false }, { id:spawned.subtasks[1].id, title:'s2', done:false }],
    createdAt:first.updatedAt, updatedAt:first.updatedAt
  });
  assert.equal(new Set([task, spawned].flatMap(({ id, subtasks }) => [id, ...subtasks.map(step => step.id)])).size, 6, 'new ids, also for the steps');
  assert.deepEqual([titles('doing'), spawned.position], ['abc', 1]);
  dense();

  // Undo at once: the next one goes, the task repeats again in its old place.
  const undone = store.move({ id:task.id, status:'doing', index:1, undoSpawn:spawned.id });
  assert.equal('spawned' in undone, false);
  assert.deepEqual([titles('doing'), titles('done')], ['abc', '']);
  assert.deepEqual(find(task.id), { ...task, updatedAt:find(task.id).updatedAt });
  dense();

  // Done through a save (the drawer), with what the drawer changed; the next one was edited since, so undo leaves it alone.
  const saved = store.save({ task:{ ...find(task.id), title:'B', status:'done' }, baseUpdatedAt:find(task.id).updatedAt });
  assert.deepEqual([saved.task.status, saved.task.repeat, saved.task.backTo, saved.spawned.title, saved.spawned.position, titles('doing')], ['done', '', 'doing', 'B', 1, 'aBc']);
  const edited = store.save({ task:{ ...saved.spawned, title:'B2' }, baseUpdatedAt:saved.spawned.updatedAt }).task;
  store.move({ id:task.id, status:'doing', index:0, undoSpawn:edited.id });
  assert.deepEqual([titles('doing'), find(task.id).repeat, find(edited.id).repeat], ['BaB2c', '', 'weekly']);
  // Without undoSpawn, or with one that is gone, the next one stays too.
  for (const undoSpawn of [undefined, 'missing-id', 7]) {
    const { spawned:next } = store.move({ id:find(edited.id) ? edited.id : '', status:'done' });
    store.move({ id:edited.id, status:'doing', index:0, undoSpawn });
    assert.deepEqual([find(edited.id).repeat, find(next.id).repeat], ['', 'weekly']);
    const reopened = find(edited.id);
    store.save({ task:{ ...reopened, repeat:'weekly' }, baseUpdatedAt:reopened.updatedAt });
  }
  // undoSpawn only means something when a done task is taken back.
  const plain = add('d', { dueOn:'2024-06-02', repeat:'daily' });
  store.move({ id:task.id, status:'todo', index:0, undoSpawn:plain.id });
  assert.ok(find(plain.id));
  // A task that does not repeat, or was written as done from the start, has no next one.
  assert.equal('spawned' in store.move({ id:task.id, status:'done' }), false);
  assert.equal('spawned' in store.save({ task:{ title:'e', status:'done', dueOn:'2024-06-02', repeat:'daily' } }), false);
  dense();
  db.close();
}

// 每次轮到哪天（repeatOn）：短的月份不把日子带偏，只挪了这一次的下一次还从原来的日子数起。
function repeatDays() {
  const { store, db, add, clock, find } = setup();
  const finishOn = (id, today) => {
    clock.at = Date.parse(`${today}T02:00:00.000Z`);
    return store.move({ id, status:'done' }).spawned;
  };
  // Done on its day each time.
  const days = (task, count) => Array.from({ length:count }, () => (task = finishOn(task.id, task.dueOn)).dueOn);
  assert.deepEqual(days(add('31 号', { dueOn:'2026-10-31', repeat:'monthly' }), 6), ['2026-11-30', '2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  assert.deepEqual(days(add('2 月 29 日', { dueOn:'2024-02-29', repeat:'yearly' }), 4), ['2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
  // 「每月底」 written on 30 November: the page sends the day it means.
  assert.deepEqual(days(add('月底', { dueOn:'2026-11-30', repeat:'monthly', repeatOn:'2026-11-31' }), 3), ['2026-12-31', '2027-01-31', '2027-02-28']);
  // Two months late: the next one is again the last day.
  assert.equal(finishOn(add('晚了', { dueOn:'2027-02-28', repeat:'monthly', repeatOn:'2027-02-31' }).id, '2027-04-05').dueOn, '2027-04-30');

  // 每周一，推到周三（一起顺延、拖动、右键改日期都走 reschedule）：做完后下一次还是周一。
  const weekly = add('周一例会', { dueOn:'2026-12-21', repeat:'weekly' });
  const shift = (id, dueOn) => { store.reschedule({ items:[{ id, dueOn }] }); return find(id); };
  assert.deepEqual([shift(weekly.id, '2026-12-23').dueOn, find(weekly.id).repeatOn], ['2026-12-23', '2026-12-21']);
  assert.equal(shift(weekly.id, '2026-12-24').repeatOn, '2026-12-21', 'moved twice, still the Monday it was');
  assert.equal(shift(weekly.id, '2026-12-21').repeatOn, '', 'back on its day');
  shift(weekly.id, '2026-12-23');
  const next = finishOn(weekly.id, '2026-12-23');
  assert.deepEqual([next.dueOn, next.repeatOn], ['2026-12-28', '']);
  // Undo brings back the moved date and the day it repeats from.
  store.move({ id:weekly.id, status:'todo', index:0, undoSpawn:next.id });
  assert.deepEqual([find(weekly.id).dueOn, find(weekly.id).repeat, find(weekly.id).repeatOn], ['2026-12-23', 'weekly', '2026-12-21']);
  // Moved past the next Monday: that one is not made up for. Moved ahead: the same Monday does not come twice.
  shift(weekly.id, '2026-12-30');
  assert.equal(finishOn(weekly.id, '2026-12-28').dueOn, '2027-01-04');
  const early = add('提前', { dueOn:'2026-12-28', repeat:'weekly' });
  shift(early.id, '2026-12-25');
  assert.equal(finishOn(early.id, '2026-12-25').dueOn, '2027-01-04');
  const plain = add('不重复', { dueOn:'2026-12-21' });
  assert.equal(shift(plain.id, '2026-12-23').repeatOn, '', 'only a repeating task has a day of its own');

  // A save without repeatOn (the form): it stays while the date and the repeat do; a new date or repeat counts from there.
  const edit = (id, change) => {
    const task = { ...find(id), ...change };
    delete task.repeatOn;
    return store.save({ task, baseUpdatedAt:task.updatedAt }).task;
  };
  const moved = add('改表单', { dueOn:'2026-12-28', repeat:'weekly' });
  shift(moved.id, '2026-12-30');
  assert.equal(edit(moved.id, { title:'改了标题' }).repeatOn, '2026-12-28');
  assert.equal(edit(moved.id, { dueOn:'2026-12-31' }).repeatOn, '');
  assert.equal(finishOn(moved.id, '2026-12-31').dueOn, '2027-01-07');
  const monthly = add('换重复', { dueOn:'2027-02-28', repeat:'monthly', repeatOn:'2027-02-31' });
  assert.equal(edit(monthly.id, { repeat:'yearly' }).repeatOn, '');
  // With it (one change from the right-click menu sends the whole task back, undo of a delete too) it is taken.
  const sent = add('整条送回', { dueOn:'2026-12-30', repeat:'weekly', repeatOn:'2026-12-28' });
  assert.equal(store.save({ task:{ ...sent, priority:3 }, baseUpdatedAt:sent.updatedAt }).task.repeatOn, '2026-12-28');
  const gone = find(sent.id);
  store.remove({ id:gone.id, baseUpdatedAt:gone.updatedAt });
  assert.equal(store.save({ task:gone, restore:true }).task.repeatOn, '2026-12-28');
  for (const repeatOn of ['soon', '2026-13-01', '2026-02-32', '2026-02-00', 5]) invalid(() => add('x', { dueOn:'2026-12-30', repeat:'monthly', repeatOn }), '重复无效');
  // A stored one that is not a day is read as none.
  db.prepare("UPDATE my_tasks SET repeat_on = '2026-12' WHERE id = ?").run(sent.id);
  assert.equal(find(sent.id).repeatOn, '');
  db.close();
}

function boardColumns() {
  const { store, db, add, titles, dense, find } = setup();
  const names = () => store.list().columns.map(column => column.name).join(' ');
  const column = (name, index) => store.saveColumn({ column:{ name }, index });
  // Add: at the end, or at an index.
  const waiting = column(' 等回复 ');
  assert.match(waiting.column.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual([waiting.ok, waiting.column, waiting.tasks], [true, { id:waiting.column.id, name:'等回复', position:2 }, []]);
  assert.deepEqual(waiting.columns, [...seeded, waiting.column]);
  assert.equal(column('收集', 0).column.position, 0);
  assert.equal(names(), '收集 待开始 进行中 等回复');
  // A new task without a status goes to the first column; the list follows the columns.
  add('d', { status:'doing' });
  add('t', { status:'todo' });
  assert.equal(add('n').status, store.list().columns[0].id);
  assert.deepEqual(store.list().tasks.map(task => task.title), ['n', 't', 'd']);
  // Rename keeps the place; an index moves it, kept inside the list.
  assert.deepEqual(store.saveColumn({ column:{ id:'doing', name:'在做' } }).column, { id:'doing', name:'在做', position:2 });
  store.saveColumn({ column:{ id:'doing', name:'在做' }, index:0 });
  assert.equal(names(), '在做 收集 待开始 等回复');
  assert.deepEqual(store.list().tasks.map(task => task.title), ['d', 'n', 't']);
  store.saveColumn({ column:{ id:'doing', name:'在做' }, index:99 });
  assert.equal(names(), '收集 待开始 等回复 在做');
  store.saveColumn({ column:{ id:'doing', name:'在做' }, index:-1 });
  store.saveColumn({ column:{ id:'doing', name:'在做' }, index:1.5 });
  assert.equal(names(), '在做 收集 待开始 等回复');

  for (const name of ['', ' ', undefined, 7, '长'.repeat(13)]) invalid(() => column(name), '列名无效');
  invalid(() => store.saveColumn({}), '列名无效');
  for (const name of ['收集', ' 待开始 ', '已完成']) invalid(() => column(name), '已经有这一列了');
  invalid(() => store.saveColumn({ column:{ id:'todo', name:'收集' } }), '已经有这一列了');
  for (const id of ['done', 'missing-id']) {
    assert.throws(() => store.saveColumn({ column:{ id, name:'x' } }), status(404, '这一列不存在'));
    assert.throws(() => store.removeColumn({ id }), status(404, '这一列不存在'));
  }
  ['5', '6', '7', '长'.repeat(12)].forEach(name => column(name));
  invalid(() => column('9'), '最多 8 列');
  assert.equal(store.saveColumn({ column:{ id:'todo', name:'先放着' } }).columns.length, 8, 'renaming still works at the limit');

  // Delete: the tasks go to the end of the other column in their order, as an edit; done ones forget the column too.
  const [a, b, c] = ['a', 'b', 'c'].map(title => add(title, { status:'todo' }));
  store.move({ id:c.id, status:'todo', index:0 });
  store.move({ id:a.id, status:'done' });
  const done = find(a.id);
  invalid(() => store.removeColumn({ id:'todo', moveTo:'todo' }), '要挪去的那一列不存在');
  invalid(() => store.removeColumn({ id:'todo', moveTo:'done' }), '要挪去的那一列不存在');
  assert.equal(titles('todo'), 'ctb');
  const removed = store.removeColumn({ id:'todo', moveTo:waiting.column.id });
  assert.deepEqual(removed, store.list());
  assert.deepEqual([titles(waiting.column.id), removed.columns.length, removed.columns.map(one => one.position)], ['ctb', 7, [0, 1, 2, 3, 4, 5, 6]]);
  assert.ok(find(b.id).updatedAt > b.updatedAt, 'an open drawer notices');
  assert.deepEqual(find(a.id), { ...done, backTo:waiting.column.id });
  dense();
  invalid(() => store.move({ id:b.id, status:'todo', index:0 }), '状态无效');
  // Without moveTo: the first one left.
  store.removeColumn({ id:waiting.column.id });
  assert.equal(titles('doing'), 'dctb');
  store.removeColumn({ id:'doing' });
  assert.equal(titles(store.list().columns[0].id), 'ndctb', 'the first column itself can go');
  dense();
  store.list().columns.slice(1).forEach(({ id }) => store.removeColumn({ id }));
  const only = store.list().columns[0].id;
  invalid(() => store.removeColumn({ id:only }), '至少留一列');
  assert.equal(store.list().tasks.length, 6, 'no task is lost');

  // A row in a column that is not there is shown in the first one, and stays movable; a column without a name does not count.
  db.prepare("UPDATE my_tasks SET status = 'gone-column' WHERE id = ?").run(b.id);
  assert.equal(find(b.id).status, only);
  store.move({ id:b.id, status:only, index:0 });
  assert.equal(db.prepare('SELECT status FROM my_tasks WHERE id = ?').get(b.id).status, only);
  dense();
  db.exec("UPDATE my_task_columns SET name = ''");
  const reopened = createMyTaskStore(db).list();
  assert.deepEqual([reopened.columns, reopened.tasks.length], [seeded, 6], 'no usable column left: the two it started with');
  db.close();
}

function rescheduling() {
  const { store, db, add, find, clock } = setup();
  const [a, b, c] = ['a', 'b', 'c'].map(title => add(title, { dueOn:'2024-05-30', dueTime:'09:30', repeat:'daily' }));
  clock.at += 60000;
  const result = store.reschedule({ items:[{ id:a.id, dueOn:'2024-06-01' }, { id:c.id, dueOn:'2024-06-02' }] });
  assert.deepEqual(result, store.list());
  const updatedAt = new Date(clock.at).toISOString();
  assert.deepEqual([find(a.id), find(b.id), find(c.id)], [{ ...a, dueOn:'2024-06-01', repeatOn:'2024-05-30', updatedAt }, b, { ...c, dueOn:'2024-06-02', repeatOn:'2024-05-30', updatedAt }],
    'only the date and one version for all, and the day each repeats from');
  // All or nothing.
  const before = store.list();
  const refused = (items, check) => { assert.throws(() => store.reschedule({ items }), check); assert.deepEqual(store.list(), before); };
  refused([{ id:b.id, dueOn:'2024-06-01' }, { id:'missing-id', dueOn:'2024-06-01' }], status(404, '这条任务不存在'));
  for (const dueOn of ['', undefined, '2024-02-30', 'soon']) refused([{ id:b.id, dueOn:'2024-06-01' }, { id:a.id, dueOn }], status(400, '截止日无效'));
  refused([null], status(400, '标识无效'));
  for (const items of [undefined, [], {}]) refused(items, status(400, '没有要改日期的任务'));
  refused(Array(501).fill({ id:a.id, dueOn:'2024-06-05' }), status(400, '一次最多改 500 条'));
  assert.equal(store.reschedule({ items:Array(500).fill({ id:a.id, dueOn:'2024-06-05' }) }).ok, true);
  db.close();
}

function categories() {
  const { store, db, add, find, clock } = setup();
  const [a, b, c, d] = [['a', '工做'], ['b', '工作'], ['c', ''], ['d', '工做']].map(([title, category]) => add(title, { category, dueOn:'2024-06-10', priority:2 }));
  store.move({ id:d.id, status:'done' });
  const done = find(d.id);
  clock.at += 60000;
  const stamp = () => new Date(clock.at).toISOString();
  const renamed = store.renameCategory({ from:'工做', to:' 上班 ' });
  assert.deepEqual(renamed, { ...store.list(), changed:2 });
  assert.deepEqual([find(a.id), find(b.id), find(c.id), find(d.id)], [{ ...a, category:'上班', updatedAt:stamp() }, b, c, { ...done, category:'上班', updatedAt:stamp() }],
    'every task of it, the done one too; only the category and one version for all');
  // Refused: nothing is written. '' is no category, so it cannot be renamed; a missing to does not clear anything.
  const before = store.list();
  for (const from of ['工做', '', undefined, null, 5, {}]) assert.throws(() => store.renameCategory({ from, to:'x' }), status(404, '这个分类不存在'));
  for (const to of [undefined, null, 5, {}, '长'.repeat(21)]) invalid(() => store.renameCategory({ from:'上班', to }), '分类无效');
  assert.equal(store.renameCategory({ from:'上班', to:'上班' }).changed, 0);
  assert.deepEqual(store.list(), before, 'the same name is not an edit');
  // Into one that is there: they become one.
  clock.at += 60000;
  assert.equal(store.renameCategory({ from:'上班', to:'工作' }).changed, 2);
  assert.deepEqual([a, b, c, d].map(task => find(task.id).category), ['工作', '工作', '', '工作']);
  assert.equal(store.renameCategory({ from:'工作', to:'长'.repeat(20) }).changed, 3);
  // '' (or only spaces) takes the category off; the tasks stay.
  assert.equal(store.renameCategory({ from:'长'.repeat(20), to:' ' }).changed, 3);
  assert.deepEqual(store.list().tasks.map(task => task.category), ['', '', '', '']);
  // An open drawer of a renamed task must not save over it.
  assert.throws(() => store.save({ task:a, baseUpdatedAt:a.updatedAt }), status(409));
  db.close();
}

async function serverTests() {
  child = spawn(process.execPath, [serverFile], {
    env:{ ...process.env, TRADE_APP_DATA_DIR:testDir, TRADE_APP_PORT:String(port), TRADE_APP_NO_OPEN:'1', TRADE_API_TOKEN:apiToken, TRADE_INSTANCE_NONCE:instanceNonce },
    stdio:'ignore'
  });
  await waitForHealth();
  const post = (route, body, allowError = false) => request(`/api/my-tasks/${route}`, { method:'POST', body, allowError });
  assert.equal((await fetch(`${baseUrl}/api/my-tasks`)).status, 401, 'needs the session token');
  for (const route of ['save', 'move', 'delete', 'reschedule', 'columns/save', 'columns/delete', 'categories/rename']) {
    const plain = await fetch(`${baseUrl}/api/my-tasks/${route}`, { method:'POST', headers:{ Authorization:`Bearer ${apiToken}`, 'Content-Type':'text/plain' }, body:'{}' });
    assert.equal(plain.status, 415, `${route} needs JSON`);
  }
  assert.deepEqual(await request('/api/my-tasks'), { ok:true, tasks:[], columns:seeded });

  const first = await post('save', { task:{ title:'约验货时间', category:'工作' } });
  assert.deepEqual([first.ok, first.task.status, first.tasks.length], [true, 'todo', 1]);
  assert.ok(first.backup, 'a write makes the automatic backup');
  const second = (await post('save', { task:{ title:'订机票', category:'个人' } })).task;
  const moved = await post('move', { id:second.id, status:'todo', index:0 });
  assert.deepEqual(moved.tasks.map(task => [task.title, task.position]), [['订机票', 0], ['约验货时间', 1]]);
  const done = await post('move', { id:second.id, status:'done', index:0 });
  assert.ok(done.tasks[1].doneAt);
  const edited = (await post('save', { task:{ ...first.task, title:'改过的标题' }, baseUpdatedAt:first.task.updatedAt })).task;
  const refused = async (route, body, code, message) => {
    const { status:got, data } = await post(route, body, true);
    assert.deepEqual([got, data.ok, data.message], [code, false, message]);
    return data;
  };
  await refused('save', { task:{ title:' ' } }, 400, '标题无效');
  const stale = await refused('save', { task:first.task, baseUpdatedAt:first.task.updatedAt }, 409, '这条任务在别处改过');
  assert.deepEqual(stale.current, edited, 'the conflict carries the task as it is now');
  await refused('move', { id:'missing-id', status:'todo', index:0 }, 404, '这条任务不存在');
  await refused('delete', { id:edited.id }, 428, '请刷新后再删除');

  // The next occurrence, the columns and the shared dates go through the same way; everything is put back as it was.
  const weekly = (await post('save', { task:{ title:'周报', dueOn:'2099-01-01', repeat:'weekly' } })).task;
  const { spawned } = await post('move', { id:weekly.id, status:'done' });
  assert.equal(spawned.dueOn, '2099-01-08');
  const { tasks:undone } = await post('move', { id:weekly.id, status:'todo', index:0, undoSpawn:spawned.id });
  assert.deepEqual(undone.map(task => [task.title, task.repeat]), [['周报', 'weekly'], ['改过的标题', ''], ['订机票', '']]);
  const { column } = await post('columns/save', { column:{ name:'等回复' }, index:1 });
  assert.equal(column.position, 1);
  await post('move', { id:weekly.id, status:column.id, index:0 });
  assert.deepEqual((await post('columns/delete', { id:column.id })).columns, seeded);
  const shifted = (await post('reschedule', { items:[{ id:weekly.id, dueOn:'2099-02-01' }] })).tasks.find(task => task.id === weekly.id);
  assert.deepEqual([shifted.dueOn, shifted.status], ['2099-02-01', 'todo']);
  await refused('reschedule', { items:[{ id:'missing-id', dueOn:'2099-02-01' }] }, 404, '这条任务不存在');
  await post('save', { task:{ title:'订展位', category:'展会' } });
  const relabelled = await post('categories/rename', { from:'展会', to:'会展' });
  assert.deepEqual([relabelled.changed, relabelled.columns.length, relabelled.tasks.filter(task => task.category === '会展').length], [1, 2, 1]);
  const stand = relabelled.tasks.find(task => task.category === '会展');
  await post('delete', { id:stand.id, baseUpdatedAt:stand.updatedAt });
  await refused('categories/rename', { from:'展会', to:'x' }, 404, '这个分类不存在');
  await refused('columns/save', { column:{ name:'进行中' } }, 400, '已经有这一列了');
  await post('delete', { id:weekly.id, baseUpdatedAt:shifted.updatedAt });
  await post('columns/save', { column:{ id:'todo', name:'收集' } });

  // Never part of the order data the page saves and exports; a backup has it, and its preview says how many.
  assert.ok(!JSON.stringify(await request('/api/data')).includes('改过的标题'), 'not in /api/data');
  const backup = await request('/api/manual-backup', { method:'POST', body:{} });
  const removed = await post('delete', { id:edited.id, baseUpdatedAt:edited.updatedAt });
  assert.deepEqual([removed.deleted, removed.task, removed.tasks.length], [1, edited, 1]);
  const back = await post('save', { task:removed.task, restore:true });
  assert.deepEqual([back.task.id, back.task.createdAt, back.tasks.length], [edited.id, edited.createdAt, 2]);
  await post('delete', { id:edited.id, baseUpdatedAt:back.task.updatedAt });
  const preview = await request('/api/backup-preview', { method:'POST', body:{ name:backup.name } });
  assert.deepEqual([preview.counts.myTasks, preview.current.myTasks], [2, 1]);
  // After a restore the routes read the restored database, not the closed one.
  await post('columns/save', { column:{ id:'todo', name:'备份之后的名字' } });
  await request('/api/restore-backup', { method:'POST', body:{ name:backup.name } });
  const restored = await request('/api/my-tasks');
  assert.deepEqual(restored.tasks.map(task => task.title), ['改过的标题', '订机票']);
  assert.equal(restored.columns[0].name, '收集', 'the columns come back with it');
  assert.equal((await post('save', { task:{ title:'恢复后还能记' } })).tasks.length, 3);
}

async function waitForHealth() {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/health`, { headers:{ Authorization:`Bearer ${apiToken}` } });
      if (response.ok && (await response.json()).instanceNonce === instanceNonce) return;
    } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('server health check timed out');
}

async function request(route, { method = 'GET', body, allowError = false } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method, headers:{ Authorization:`Bearer ${apiToken}`, ...(body === undefined ? {} : { 'Content-Type':'application/json' }) },
    body:body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok && !allowError) throw new Error(data.message || `${route} HTTP ${response.status}`);
  return allowError ? { status:response.status, data } : data;
}

async function stopServer() {
  if (!child || child.exitCode !== null) return;
  const processToStop = child;
  child = null;
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 3000);
    processToStop.once('exit', () => { clearTimeout(timer); resolve(); });
    processToStop.kill('SIGTERM');
  });
}

(async () => {
  fields();
  editDeleteRestore();
  moving();
  capAndBadRows();
  failedWrite();
  oldTable();
  repeating();
  repeatDays();
  boardColumns();
  rescheduling();
  categories();
  await serverTests();
  console.log('My task store test passed: fields and their limits, edit and delete versions, undo of a delete, moves inside and between columns with places renumbered, done time, list order, 5000 cap, rows from a restored backup, failed write undone, a V3.230 table, the next occurrence of a repeating task and its undo, board columns, new dates for several at once; routes: token and JSON guards, round trip, conflict, kept out of order data, backup, preview and restore.');
})().catch(error => {
  console.error(`My task store test failed: ${error.stack || error.message}`);
  process.exitCode = 1;
}).finally(async () => {
  await stopServer();
  try { fs.rmSync(testDir, { recursive:true, force:true }); } catch (_) {}
});
