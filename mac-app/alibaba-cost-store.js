'use strict';
const crypto = require('node:crypto');

// 阿里巴巴国际站的费用（数据与目标 › 阿里费用）。两张表：
// - alibaba_costs：年付的费用一笔一行（基础会员 base、顶级展位 top），带计费起止日；摊到每个月由页面按月平分来算。
// - alibaba_ad_months：广告费（直通车）每月一个数，记当月消耗。
// 只在这两张表里：订单、客户、续费、导出导入、全局搜索都不读；每小时的 SQLite 备份带着它们。金额都是人民币。
const kinds = ['base', 'top'];
const maxAmount = 10000000;
const maxYears = 5;
const minDate = '2000-01-01';
const maxDate = '2100-12-31';

function fail(message, status = 400) { const error = new Error(message); error.status = status; throw error; }
function stripControls(text) { return text.replace(/[\u0000-\u001f\u007f]+/g, ' '); }
function bounded(value, name, max, required = true) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' || value.length > max) fail(`${name}无效`);
  const text = stripControls(value).trim();
  if (required && !text) fail(`${name}无效`);
  return text;
}
function localDate(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function validDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const date = match && new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Boolean(date) && date.toISOString().slice(0, 10) === text && text >= minDate && text <= maxDate;
}
function isoDate(value, name) {
  const text = bounded(value, name, 10);
  if (!validDate(text)) fail(`${name}无效`);
  return text;
}
function addYears(text, years) {
  const [y, m, d] = text.split('-').map(Number);
  const date = new Date(Date.UTC(y + years, m - 1, d));
  // 2 月 29 日加几年落到没有 29 日的年份：取 2 月最后一天。
  if (date.getUTCMonth() !== m - 1) date.setUTCDate(0);
  return date.toISOString().slice(0, 10);
}
// 金额：数字或普通小数写法（0x10、1e3 不算），大于 0，到分。
function money(value, name) {
  let number = NaN;
  if (typeof value === 'number') number = value;
  else if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) number = Number(value.trim());
  const cents = Math.round(number * 100);
  if (!Number.isFinite(number) || cents <= 0 || cents > maxAmount * 100) fail(`${name}无效`);
  return cents / 100;
}
function monthKey(value) {
  const text = bounded(value, '月份', 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text) || text < minDate.slice(0, 7) || text > maxDate.slice(0, 7)) fail('月份无效');
  return text;
}

function cleanItem(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('阿里费用内容无效');
  const id = input.id === undefined || input.id === '' ? crypto.randomUUID() : bounded(input.id, '标识', 64);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) fail('标识无效');
  if (!kinds.includes(input.kind)) fail('类型无效');
  const startsOn = isoDate(input.startsOn, '计费开始');
  const endsOn = isoDate(input.endsOn, '计费结束');
  if (endsOn < startsOn) fail('计费结束不能早于开始');
  if (endsOn >= addYears(startsOn, maxYears)) fail(`计费周期不能超过 ${maxYears} 年`);
  const paidOn = input.paidOn ? isoDate(input.paidOn, '付款日') : '';
  return {
    id, kind:input.kind, name:bounded(input.name, '名称', 60), amount:money(input.amount, '金额'),
    startsOn, endsOn, paidOn, note:bounded(input.note, '备注', 200, false)
  };
}
// 行在保存时查过，但恢复的备份会带着自己的行：读出来再看一遍，坏的不给页面。
function fromRow(row) {
  if (!kinds.includes(row.kind) || !validDate(row.starts_on) || !validDate(row.ends_on) || row.ends_on < row.starts_on) return null;
  if (!Number.isFinite(row.amount) || row.amount <= 0 || typeof row.name !== 'string' || !row.name) return null;
  return {
    id:row.id, kind:row.kind, name:row.name, amount:row.amount, startsOn:row.starts_on, endsOn:row.ends_on,
    paidOn:validDate(row.paid_on) ? row.paid_on : '', note:typeof row.note === 'string' ? row.note : '',
    createdAt:row.created_at, updatedAt:row.updated_at
  };
}

function createAlibabaCostStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS alibaba_costs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      amount REAL NOT NULL CHECK(amount > 0),
      starts_on TEXT NOT NULL,
      ends_on TEXT NOT NULL,
      paid_on TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS alibaba_ad_months (
      month TEXT PRIMARY KEY,
      amount REAL NOT NULL CHECK(amount > 0),
      updated_at TEXT NOT NULL
    );
  `);
  const write = operation => input => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation(input);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  // Each write gets a time later than any stored one, so an edit made in another window is always noticed.
  const nextStamp = () => {
    const last = db.prepare('SELECT MAX(updated_at) AS at FROM alibaba_costs').get()?.at;
    return new Date(Math.max(Date.now(), (Date.parse(last) || 0) + 1)).toISOString();
  };
  const conflict = row => {
    const error = new Error('这一笔在别处改过');
    error.status = 409;
    error.publicDetails = { current:fromRow(row) };
    throw error;
  };
  const ads = () => {
    const out = {};
    db.prepare('SELECT month, amount FROM alibaba_ad_months ORDER BY month').all().forEach(row => {
      if (/^\d{4}-(0[1-9]|1[0-2])$/.test(row.month) && Number.isFinite(row.amount) && row.amount > 0) out[row.month] = row.amount;
    });
    return out;
  };
  return {
    list() {
      const items = db.prepare('SELECT * FROM alibaba_costs ORDER BY starts_on, created_at, id').all().map(fromRow).filter(Boolean);
      return { ok:true, items, ads:ads() };
    },
    // input: { item, baseUpdatedAt?, restore? }. baseUpdatedAt = the version the page edited; restore = undo of a delete.
    save:write((input = {}) => {
      const item = cleanItem(input.item);
      const previous = db.prepare('SELECT * FROM alibaba_costs WHERE id = ?').get(item.id);
      if (previous && (input.restore === true || (typeof input.baseUpdatedAt === 'string' && previous.updated_at !== input.baseUpdatedAt))) conflict(previous);
      if (!previous && typeof input.baseUpdatedAt === 'string' && input.restore !== true) fail('这一笔已在别处删除', 404);
      const now = nextStamp();
      const restoredAt = input.restore === true && typeof input.item.createdAt === 'string' && !Number.isNaN(Date.parse(input.item.createdAt)) ? input.item.createdAt : '';
      db.prepare(`
        INSERT INTO alibaba_costs(id, kind, name, amount, starts_on, ends_on, paid_on, note, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name, amount = excluded.amount, starts_on = excluded.starts_on,
          ends_on = excluded.ends_on, paid_on = excluded.paid_on, note = excluded.note, updated_at = excluded.updated_at
      `).run(item.id, item.kind, item.name, item.amount, item.startsOn, item.endsOn, item.paidOn, item.note, previous?.created_at || restoredAt || now, now);
      return { ok:true, item:fromRow(db.prepare('SELECT * FROM alibaba_costs WHERE id = ?').get(item.id)) };
    }),
    remove:write((input = {}) => {
      const id = bounded(input.id, '标识', 64);
      const row = db.prepare('SELECT * FROM alibaba_costs WHERE id = ?').get(id);
      if (!row) fail('这一笔不存在', 404);
      if (typeof input.baseUpdatedAt !== 'string') fail('请刷新后再删除', 428);
      if (row.updated_at !== input.baseUpdatedAt) conflict(row);
      db.prepare('DELETE FROM alibaba_costs WHERE id = ?').run(id);
      return { ok:true, deleted:1, item:fromRow(row) };
    }),
    // 一个月的广告费（当月消耗）；amount 为空或 0 = 删掉这个月。今天所在月以后的月份还没发生，不收。
    setAd:write((input = {}) => {
      const month = monthKey(input.month);
      if (month > localDate().slice(0, 7)) fail('还没到这个月');
      const empty = input.amount === null || input.amount === undefined || input.amount === '' || input.amount === 0 || input.amount === '0';
      if (empty) db.prepare('DELETE FROM alibaba_ad_months WHERE month = ?').run(month);
      else {
        db.prepare(`INSERT INTO alibaba_ad_months(month, amount, updated_at) VALUES(?, ?, ?)
          ON CONFLICT(month) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`).run(month, money(input.amount, '广告费'), new Date().toISOString());
      }
      return { ok:true, ads:ads() };
    })
  };
}

module.exports = { createAlibabaCostStore, alibabaCostKinds:kinds };
