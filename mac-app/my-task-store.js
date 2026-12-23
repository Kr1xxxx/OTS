'use strict';
const crypto = require('node:crypto');
const { fail, bounded, isoDate, validDate, transaction } = require('./store-fields');

// 任务：Krix 自己记的任务（清单和看板是同一批数据）。和「今日待办」（按订单算出来的）没有关系。
// 只在 my_tasks 这张表里：订单、客户、导出导入、全局搜索、报表都不读；SQLite 备份带着它。
// position 是在「待开始」「进行中」里从 0 排起的位置，每次写完都重新排成 0、1、2…；「已完成」按做完的时间倒着排，position 是 0。
const statuses = ['todo', 'doing', 'done'];
const maxTasks = 5000;
const maxTitle = 200;
const maxNote = 2000;
const maxCategory = 20;
const idPattern = /^[A-Za-z0-9-]{8,64}$/;

function statusOf(value) {
  if (!statuses.includes(value)) fail('状态无效');
  return value;
}
// 先去掉首尾空白再量长度：末尾多一个空格不算超长。
function label(value, name, max, required) {
  return bounded(typeof value === 'string' ? value.trim() : value, name, max, required);
}
// 备注可以分行：换行留着，别的控制字符换成空格。
function noteText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('备注无效');
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim();
  if (text.length > maxNote) fail('备注无效');
  return text;
}
function cleanTask(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('任务内容无效');
  const id = input.id === undefined || input.id === null || input.id === '' ? crypto.randomUUID() : bounded(input.id, '标识', 64);
  if (!idPattern.test(id)) fail('标识无效');
  if (input.important !== undefined && typeof input.important !== 'boolean') fail('重要无效');
  return {
    id,
    title:label(input.title, '标题', maxTitle, true),
    note:noteText(input.note),
    dueOn:input.dueOn === undefined || input.dueOn === null || input.dueOn === '' ? '' : isoDate(input.dueOn, '截止日'),
    category:label(input.category, '分类', maxCategory, false),
    important:input.important === true,
    status:input.status === undefined ? '' : statusOf(input.status)
  };
}
// 页面和这里写的时间都是 toISOString 的样子；别的写法排序会乱，不认。
function validTime(text) {
  const at = typeof text === 'string' ? Date.parse(text) : NaN;
  return Number.isFinite(at) && new Date(at).toISOString() === text && text.length === 24;
}
// 行在保存时查过，但恢复的备份会带着自己的行：读出来再看一遍，坏的不给页面。
function fromRow(row) {
  if (!idPattern.test(row.id) || !statuses.includes(row.status) || typeof row.title !== 'string' || !row.title.trim()) return null;
  if (!validTime(row.created_at) || !validTime(row.updated_at)) return null;
  return {
    id:row.id, title:row.title, note:typeof row.note === 'string' ? row.note : '',
    dueOn:validDate(row.due_on) ? row.due_on : '', category:typeof row.category === 'string' ? row.category : '',
    important:row.important === 1, status:row.status,
    position:Number.isInteger(row.position) && row.position >= 0 ? row.position : 0,
    doneAt:row.status !== 'done' ? '' : validTime(row.done_at) ? row.done_at : row.updated_at,
    createdAt:row.created_at, updatedAt:row.updated_at
  };
}
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function byPlace(a, b) {
  return statuses.indexOf(a.status) - statuses.indexOf(b.status)
    || (a.status === 'done' ? compareText(b.doneAt, a.doneAt) || compareText(b.updatedAt, a.updatedAt) : a.position - b.position)
    || compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id);
}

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
  `);
  const write = operation => input => transaction(db, () => operation(input && typeof input === 'object' ? input : {}));
  const all = () => db.prepare('SELECT * FROM my_tasks').all().map(fromRow).filter(Boolean).sort(byPlace);
  const column = (tasks, status) => tasks.filter(task => task.status === status);
  // Each write gets a time later than any stored one, so an edit made in another window is always noticed.
  const nextStamp = tasks => new Date(tasks.reduce((last, task) => Math.max(last, Date.parse(task.updatedAt) + 1), now())).toISOString();
  const put = task => db.prepare(`
    INSERT OR REPLACE INTO my_tasks(id, title, note, due_on, category, important, status, position, done_at, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(task.id, task.title, task.note, task.dueOn, task.category, task.important ? 1 : 0, task.status, task.position, task.doneAt, task.createdAt, task.updatedAt);
  // Positions of one column become 0, 1, 2 …. updated_at stays: being pushed down a place is not an edit, and an
  // open drawer of that task must still save.
  const renumber = tasks => {
    const place = db.prepare('UPDATE my_tasks SET position = ? WHERE id = ?');
    tasks.forEach((task, index) => { if (task.position !== index) place.run(index, task.id); });
  };
  // Puts the task into its column at index (the end when there is none) and closes the gap where it came from.
  const settle = (others, task, index) => {
    put(task);
    ['todo', 'doing'].forEach(status => {
      const tasks = column(others, status);
      if (status === task.status) tasks.splice(index === undefined ? tasks.length : Math.min(Math.max(index, 0), tasks.length), 0, task);
      renumber(tasks);
    });
  };
  const conflict = task => {
    const error = new Error('这条任务在别处改过');
    error.status = 409;
    error.publicDetails = { current:task };
    throw error;
  };
  return {
    list() { return { ok:true, tasks:all() }; },
    // input: { task, baseUpdatedAt?, restore? }. baseUpdatedAt = the version the page edited; restore = undo of a delete.
    save:write(input => {
      const clean = cleanTask(input.task);
      const restore = input.restore === true;
      const before = all();
      const previous = before.find(task => task.id === clean.id);
      if (previous && (restore || (typeof input.baseUpdatedAt === 'string' && previous.updatedAt !== input.baseUpdatedAt))) conflict(previous);
      if (!previous && typeof input.baseUpdatedAt === 'string' && !restore) fail('这条任务已在别处删除', 404);
      if (!previous && before.length >= maxTasks) fail(`任务最多记 ${maxTasks} 条，删掉一些再记`);
      const stamp = nextStamp(before);
      const status = clean.status || previous?.status || 'todo';
      const stays = previous?.status === status;
      // Undo of a delete brings back when it was written, when it was done and its old place.
      const kept = (value, fallback) => restore && validTime(value) ? value : fallback;
      const task = {
        ...clean, status, position:stays ? previous.position : 0,
        doneAt:status !== 'done' ? '' : stays ? previous.doneAt : kept(input.task.doneAt, new Date(now()).toISOString()),
        createdAt:previous?.createdAt || kept(input.task.createdAt, stamp), updatedAt:stamp
      };
      const index = stays ? previous.position : restore && Number.isInteger(input.task.position) ? input.task.position : undefined;
      settle(before.filter(other => other.id !== task.id), task, index);
      const tasks = all();
      return { ok:true, task:tasks.find(other => other.id === task.id), tasks };
    }),
    // input: { id, status, index }. index counts the column's other tasks and is ignored for done.
    move:write(input => {
      const id = bounded(input.id, '标识', 64);
      const status = statusOf(input.status);
      if (status !== 'done' && !Number.isInteger(input.index)) fail('位置无效');
      const before = all();
      const previous = before.find(task => task.id === id);
      if (!previous) fail('这条任务不存在', 404);
      const stays = previous.status === status;
      if (stays && status === 'done') return { ok:true, tasks:before };
      // Another place in the same column is not an edit either, so the version moves on only with the status.
      settle(before.filter(task => task.id !== id), {
        ...previous, status, position:0, doneAt:status === 'done' ? new Date(now()).toISOString() : '', updatedAt:stays ? previous.updatedAt : nextStamp(before)
      }, input.index);
      return { ok:true, tasks:all() };
    }),
    remove:write(input => {
      const id = bounded(input.id, '标识', 64);
      const before = all();
      const task = before.find(other => other.id === id);
      if (!task) fail('这条任务不存在', 404);
      if (typeof input.baseUpdatedAt !== 'string') fail('请刷新后再删除', 428);
      if (task.updatedAt !== input.baseUpdatedAt) conflict(task);
      db.prepare('DELETE FROM my_tasks WHERE id = ?').run(id);
      if (task.status !== 'done') renumber(column(before.filter(other => other.id !== id), task.status));
      return { ok:true, deleted:1, task, tasks:all() };
    })
  };
}

module.exports = { createMyTaskStore };
