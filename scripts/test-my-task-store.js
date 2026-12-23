#!/usr/bin/env node
// 任务（Krix 自己记的）的存储（mac-app/my-task-store.js）：校验、增改删、撤销删除、别处改过、栏内和栏间移动后重新排位置、
// 做完的时间、清单的顺序、条数上限、恢复的备份里的坏行。时钟是假的，不看今天几号。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createMyTaskStore } = require('../mac-app/my-task-store');

const invalid = (fn, message) => assert.throws(fn, error => error.status === 400 && error.message === message, message);
const status = (code, message) => error => error.status === code && (!message || error.message === message);
const start = Date.parse('2024-06-01T02:00:00.000Z');

function setup() {
  const db = new DatabaseSync(':memory:');
  const clock = { at:start };
  const store = createMyTaskStore(db, { now:() => clock.at });
  const add = (title, more = {}) => store.save({ task:{ title, ...more } }).task;
  const titles = (column, tasks = store.list().tasks) => tasks.filter(task => task.status === column).map(task => task.title).join('');
  // Positions of 待开始 and 进行中 are always 0, 1, 2 …, in the order the list gives them.
  const dense = () => ['todo', 'doing'].forEach(column => {
    const positions = store.list().tasks.filter(task => task.status === column).map(task => task.position);
    assert.deepEqual(positions, positions.map((_, index) => index), `${column} positions`);
  });
  return { db, clock, store, add, titles, dense };
}

function fields() {
  const { store, db } = setup();
  assert.deepEqual(store.list(), { ok:true, tasks:[] });
  const first = store.save({ task:{ title:'  约验货\n时间 ', note:' 第一行\r\n第二行\t完 ', dueOn:'2024-06-10', category:' 工作 ', important:true } });
  assert.match(first.task.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(first.task, {
    id:first.task.id, title:'约验货 时间', note:'第一行\n第二行 完', dueOn:'2024-06-10', category:'工作', important:true, status:'todo', position:0, doneAt:'',
    createdAt:'2024-06-01T02:00:00.000Z', updatedAt:'2024-06-01T02:00:00.000Z'
  });
  assert.deepEqual(first.tasks, [first.task]);
  const plain = store.save({ task:{ title:'x' } }).task;
  assert.deepEqual([plain.note, plain.dueOn, plain.category, plain.important, plain.status, plain.position], ['', '', '', false, 'todo', 1]);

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
  bad({ title:'a', important:'yes' }, '重要无效');
  bad({ title:'a', status:'later' }, '状态无效');
  bad({ title:'a', id:'../x' }, '标识无效');
  const longest = store.save({ task:{ title:`${'长'.repeat(200)} `, note:'长'.repeat(2000), category:`${'长'.repeat(20)} ` } }).task;
  assert.deepEqual([longest.title.length, longest.note.length, longest.category.length], [200, 2000, 20], 'the limits themselves are fine, outer spaces do not count');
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
  // Times that are not times are not taken over.
  const odd = store.save({ task:{ title:'f', status:'done', doneAt:'soon', createdAt:'soon' }, restore:true }).task;
  assert.deepEqual([odd.doneAt, odd.createdAt], [new Date(clock.at).toISOString(), odd.updatedAt]);
  db.close();
}

function moving() {
  const { store, add, titles, dense, clock, db } = setup();
  const id = Object.fromEntries(['a', 'b', 'c', 'd'].map(title => [title, add(title).id]));
  id.x = add('x', { status:'doing' }).id;
  const move = (title, column, index) => { const { ok, tasks } = store.move({ id:id[title], status:column, index }); assert.equal(ok, true); assert.deepEqual(tasks, store.list().tasks); dense(); };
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
  assert.equal(find('c').doneAt, new Date(clock.at).toISOString());
  clock.at += 1000;
  move('a', 'done', 5);
  assert.equal(titles('done'), 'ac', 'newest first');
  const doneAt = find('c').doneAt;
  clock.at += 1000;
  move('c', 'done', 0);
  assert.deepEqual([find('c').doneAt, titles('done')], [doneAt, 'ac'], 'done again changes nothing');
  move('c', 'todo', 0);
  assert.deepEqual([find('c').doneAt, titles('todo')], ['', 'cbd']);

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
  assert.equal(finished.doneAt, new Date(clock.at).toISOString());
  clock.at += 1000;
  assert.equal(store.save({ task:{ ...finished, title:'B' }, baseUpdatedAt:finished.updatedAt }).task.doneAt, finished.doneAt, 'editing a done task keeps when it was done');
  const reopened = saveStatus('b', 'todo');
  assert.deepEqual([reopened.doneAt, titles('todo')], ['', 'dB']);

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
  insert.run('bad-status', 'b', '', '', '', 0, 'later', 0, '', at, at);
  insert.run('bad-title1', '  ', '', '', '', 0, 'todo', 0, '', at, at);
  insert.run('bad-time-1', 'b', '', '', '', 0, 'todo', 0, '', at, 'zzz');
  insert.run('bad-time-2', 'b', '', '', '', 0, 'todo', 0, '', '2024', at);
  insert.run('x', 'b', '', '', '', 0, 'todo', 0, '', at, at);
  insert.run('odd-row-01', 'c', '', 'soon', '', 5, 'todo', 7, at, at, at);
  insert.run('odd-row-02', 'd', '', '', '', 0, 'done', 0, 'soon', at, at);
  const tasks = store.list().tasks;
  assert.deepEqual(tasks.map(task => task.id), [good.id, 'odd-row-01', 'odd-row-02']);
  assert.deepEqual([tasks[1].dueOn, tasks[1].important, tasks[1].doneAt, tasks[2].doneAt], ['', false, '', at]);
  // The next write puts the places in order again, and a bad row does not take one.
  add('e');
  assert.equal(titles('todo'), 'ace');
  dense();
  assert.throws(() => store.move({ id:'bad-status', status:'todo', index:0 }), status(404));

  db.exec('BEGIN');
  for (let index = store.list().tasks.length; index < 4999; index++) insert.run(`filler-${index}`, 'f', '', '', '', 0, 'done', 0, at, at, at);
  db.exec('COMMIT');
  const last = add('last');
  assert.equal(store.list().tasks.length, 5000);
  invalid(() => add('one more'), '任务最多记 5000 条，删掉一些再记');
  assert.equal(store.save({ task:{ ...last, title:'still edits' }, baseUpdatedAt:last.updatedAt }).task.title, 'still edits');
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

(async () => {
  fields();
  editDeleteRestore();
  moving();
  capAndBadRows();
  failedWrite();
  console.log('My task store test passed: fields and their limits, edit and delete versions, undo of a delete, moves inside and between columns with places renumbered, done time, list order, 5000 cap, rows from a restored backup, failed write undone.');
})().catch(error => {
  console.error(`My task store test failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
