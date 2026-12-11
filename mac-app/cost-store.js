'use strict';
const crypto = require('node:crypto');

// 数据与目标 › 平台费用 / 公司成本。两本账（book）共用两张表：
// - cost_items：一笔一行，带计费起止日。per = 'total'（总额按月平分到每个月，年费、预付）或 'month'（每月固定这么多，工资、房租）。
//   摊到每个月由页面来算。
// - cost_months：某一类某一个月的实际数（平台的广告费记当月消耗；公司的水电、办公这类零星开支）。
// 只在这两张表里：订单、客户、续费、导出导入、全局搜索都不读；每小时的 SQLite 备份带着它们。金额都是人民币。
// 平台费用的顶级展位（top）多两样可选的：竞拍日 auction_on（下一期的竞拍，页面提前 60 天在那一行标出来）和月均点击 clicks（算每次点击多少钱）；
// 别的类别这两列存空和 0。问鼎（wending）2026-12-11 起单独一类，之前记成基础会员、名称里带「问鼎」的打开时挪过去。
// 2026-12 第一版叫「阿里费用」，表是 alibaba_costs / alibaba_ad_months：打开旧库（或恢复旧备份）时搬进来再删掉旧表。
const books = {
  platform:{ items:['base', 'wending', 'top'], months:['ad'], pers:['total'] },
  company:{ items:['salary', 'rent', 'service', 'other'], months:['utility', 'office', 'travel', 'misc'], pers:['month', 'total'] }
};
const maxAmount = 10000000;
const maxYears = 5;
const maxClicks = 10000000;
// 一次粘贴最多记多少笔：够一张多年的费用表，又不让一个请求把库写满。
const maxBatch = 500;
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
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
function monthKey(value) {
  const text = bounded(value, '月份', 7);
  if (!monthPattern.test(text) || text < minDate.slice(0, 7) || text > maxDate.slice(0, 7)) fail('月份无效');
  return text;
}
function bookOf(value) {
  if (typeof value !== 'string' || !Object.hasOwn(books, value)) fail('账本无效');
  return value;
}

// 月均点击：不填是 0；整数，数字或纯数字文字都行。
function clickCount(value) {
  if (value === undefined || value === null || value === '') return 0;
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isInteger(number) || number < 0 || number > maxClicks) fail('月均点击无效');
  return number;
}
function cleanItem(input, book) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('费用内容无效');
  const id = input.id === undefined || input.id === '' ? crypto.randomUUID() : bounded(input.id, '标识', 64);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) fail('标识无效');
  if (!books[book].items.includes(input.kind)) fail('类型无效');
  const per = input.per === undefined ? 'total' : input.per;
  if (!books[book].pers.includes(per)) fail('记法无效');
  const startsOn = isoDate(input.startsOn, '计费开始');
  // 每月固定的可以不填结束日：存成空字符串（列是 NOT NULL），页面从开始那个月起一直算下去。年费、预付必须有结束日。
  const open = per === 'month' && (input.endsOn === undefined || input.endsOn === null || input.endsOn === '');
  const endsOn = open ? '' : isoDate(input.endsOn, '计费结束');
  if (!open && endsOn < startsOn) fail('计费结束不能早于开始');
  if (!open && endsOn >= addYears(startsOn, maxYears)) fail(`计费周期不能超过 ${maxYears} 年`);
  const paidOn = input.paidOn ? isoDate(input.paidOn, '付款日') : '';
  const top = book === 'platform' && input.kind === 'top';
  const auctionOn = top && input.auctionOn ? isoDate(input.auctionOn, '竞拍日') : '';
  return {
    id, book, kind:input.kind, per, name:bounded(input.name, '名称', 60), amount:money(input.amount, '金额'),
    startsOn, endsOn, paidOn, note:bounded(input.note, '备注', 200, false), auctionOn, clicks:top ? clickCount(input.clicks) : 0
  };
}
// 行在保存时查过，但恢复的备份会带着自己的行：读出来再看一遍，坏的不给页面。
function fromRow(row) {
  const book = books[row.book];
  if (!book || !book.items.includes(row.kind) || !book.pers.includes(row.per)) return null;
  const open = row.per === 'month' && row.ends_on === '';
  if (!validDate(row.starts_on) || (!open && (!validDate(row.ends_on) || row.ends_on < row.starts_on))) return null;
  if (!Number.isFinite(row.amount) || row.amount <= 0 || typeof row.name !== 'string' || !row.name) return null;
  return {
    id:row.id, book:row.book, kind:row.kind, per:row.per, name:row.name, amount:row.amount, startsOn:row.starts_on, endsOn:row.ends_on,
    paidOn:validDate(row.paid_on) ? row.paid_on : '', note:typeof row.note === 'string' ? row.note : '',
    auctionOn:validDate(row.auction_on) ? row.auction_on : '', clicks:Number.isInteger(row.clicks) && row.clicks > 0 && row.clicks <= maxClicks ? row.clicks : 0,
    createdAt:row.created_at, updatedAt:row.updated_at
  };
}

function createCostStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cost_items (
      id TEXT PRIMARY KEY,
      book TEXT NOT NULL,
      kind TEXT NOT NULL,
      per TEXT NOT NULL DEFAULT 'total',
      name TEXT NOT NULL,
      amount REAL NOT NULL CHECK(amount > 0),
      starts_on TEXT NOT NULL,
      ends_on TEXT NOT NULL,
      paid_on TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      auction_on TEXT NOT NULL DEFAULT '',
      clicks INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cost_months (
      book TEXT NOT NULL,
      kind TEXT NOT NULL,
      month TEXT NOT NULL,
      amount REAL NOT NULL CHECK(amount > 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(book, kind, month)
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
  const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  if (hasTable('alibaba_costs') || hasTable('alibaba_ad_months')) {
    write(() => {
      if (hasTable('alibaba_costs')) {
        db.exec(`INSERT OR IGNORE INTO cost_items(id, book, kind, per, name, amount, starts_on, ends_on, paid_on, note, created_at, updated_at)
          SELECT id, 'platform', kind, 'total', name, amount, starts_on, ends_on, paid_on, note, created_at, updated_at FROM alibaba_costs WHERE amount > 0`);
        db.exec('DROP TABLE alibaba_costs');
      }
      if (hasTable('alibaba_ad_months')) {
        db.exec(`INSERT OR IGNORE INTO cost_months(book, kind, month, amount, updated_at)
          SELECT 'platform', 'ad', month, amount, updated_at FROM alibaba_ad_months WHERE amount > 0`);
        db.exec('DROP TABLE alibaba_ad_months');
      }
    })();
  }
  // 2026-12-11 以前的库没有竞拍日和月均点击两列：补上（旧行是空和 0）。
  const columns = db.prepare('PRAGMA table_info(cost_items)').all().map(column => column.name);
  if (!columns.includes('auction_on')) db.exec("ALTER TABLE cost_items ADD COLUMN auction_on TEXT NOT NULL DEFAULT ''");
  if (!columns.includes('clicks')) db.exec('ALTER TABLE cost_items ADD COLUMN clicks INTEGER NOT NULL DEFAULT 0');
  // 问鼎单独一类以前记在基础会员里：名称里带「问鼎」的挪过去（只有这一种挪法；恢复旧备份时同样再挪一遍）。
  db.prepare("UPDATE cost_items SET kind = 'wending' WHERE book = 'platform' AND kind = 'base' AND name LIKE '%问鼎%'").run();
  // Each write gets a time later than any stored one, so an edit made in another window is always noticed.
  const nextStamp = () => {
    const last = db.prepare('SELECT MAX(updated_at) AS at FROM cost_items').get()?.at;
    return new Date(Math.max(Date.now(), (Date.parse(last) || 0) + 1)).toISOString();
  };
  const upsert = (item, createdAt, updatedAt) => db.prepare(`
    INSERT INTO cost_items(id, book, kind, per, name, amount, starts_on, ends_on, paid_on, note, auction_on, clicks, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, per = excluded.per, name = excluded.name, amount = excluded.amount, starts_on = excluded.starts_on,
      ends_on = excluded.ends_on, paid_on = excluded.paid_on, note = excluded.note, auction_on = excluded.auction_on, clicks = excluded.clicks, updated_at = excluded.updated_at
  `).run(item.id, item.book, item.kind, item.per, item.name, item.amount, item.startsOn, item.endsOn, item.paidOn, item.note, item.auctionOn, item.clicks, createdAt, updatedAt);
  const conflict = row => {
    const error = new Error('这一笔在别处改过');
    error.status = 409;
    error.publicDetails = { current:fromRow(row) };
    throw error;
  };
  // { platform:{ ad:{ '2026-01':1200 } }, company:{ utility:{…}, … } }，每本账每一类都有（空的就是 {}）。
  const months = () => {
    const out = {};
    Object.entries(books).forEach(([book, def]) => { out[book] = Object.fromEntries(def.months.map(kind => [kind, {}])); });
    db.prepare('SELECT book, kind, month, amount FROM cost_months ORDER BY month').all().forEach(row => {
      if (out[row.book]?.[row.kind] && monthPattern.test(row.month) && Number.isFinite(row.amount) && row.amount > 0) out[row.book][row.kind][row.month] = row.amount;
    });
    return out;
  };
  return {
    list() {
      const items = db.prepare('SELECT * FROM cost_items ORDER BY starts_on, created_at, id').all().map(fromRow).filter(Boolean);
      return { ok:true, items, months:months() };
    },
    // input: { book, item, baseUpdatedAt?, restore? }. baseUpdatedAt = the version the page edited; restore = undo of a delete.
    save:write((input = {}) => {
      const item = cleanItem(input.item, bookOf(input.book));
      const previous = db.prepare('SELECT * FROM cost_items WHERE id = ?').get(item.id);
      if (previous && previous.book !== item.book) fail('这一笔不在这本账里', 409);
      if (previous && (input.restore === true || (typeof input.baseUpdatedAt === 'string' && previous.updated_at !== input.baseUpdatedAt))) conflict(previous);
      if (!previous && typeof input.baseUpdatedAt === 'string' && input.restore !== true) fail('这一笔已在别处删除', 404);
      const now = nextStamp();
      const restoredAt = input.restore === true && typeof input.item.createdAt === 'string' && !Number.isNaN(Date.parse(input.item.createdAt)) ? input.item.createdAt : '';
      upsert(item, previous?.created_at || restoredAt || now, now);
      return { ok:true, item:fromRow(db.prepare('SELECT * FROM cost_items WHERE id = ?').get(item.id)) };
    }),
    // 粘贴表格一次记好几笔：input = { book, items:[…] }，都是新的一笔。一个事务：有一笔不对就一笔都不记，错误里写是第几笔。
    saveMany:write((input = {}) => {
      const book = bookOf(input.book);
      if (!Array.isArray(input.items) || !input.items.length) fail('没有要记的');
      if (input.items.length > maxBatch) fail(`一次最多记 ${maxBatch} 笔`);
      const items = input.items.map((entry, index) => {
        try {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('费用内容无效');
          return cleanItem({ ...entry, id:undefined }, book);
        } catch (error) {
          error.message = `第 ${index + 1} 笔：${error.message}`;
          error.publicDetails = { index };
          throw error;
        }
      });
      const now = nextStamp();
      items.forEach(item => upsert(item, now, now));
      const read = db.prepare('SELECT * FROM cost_items WHERE id = ?');
      return { ok:true, items:items.map(item => fromRow(read.get(item.id))) };
    }),
    remove:write((input = {}) => {
      const id = bounded(input.id, '标识', 64);
      const row = db.prepare('SELECT * FROM cost_items WHERE id = ?').get(id);
      if (!row) fail('这一笔不存在', 404);
      if (typeof input.baseUpdatedAt !== 'string') fail('请刷新后再删除', 428);
      if (row.updated_at !== input.baseUpdatedAt) conflict(row);
      db.prepare('DELETE FROM cost_items WHERE id = ?').run(id);
      return { ok:true, deleted:1, item:fromRow(row) };
    }),
    // 某一类一个月的实际数；amount 为空或 0 = 删掉这个月。今天所在月以后的月份还没发生，不收。
    // base = 页面打开这一格时看到的数（没有就是 0）：库里现在的数和它不一样，说明别的窗口先改过，回 409 和现在的数，不覆盖。
    setMonth:write((input = {}) => {
      const book = bookOf(input.book);
      if (!books[book].months.includes(input.kind)) fail('类型无效');
      const month = monthKey(input.month);
      if (month > localDate().slice(0, 7)) fail('还没到这个月');
      if (input.base !== undefined) {
        if (typeof input.base !== 'number' || !Number.isFinite(input.base) || input.base < 0) fail('原来的数无效');
        const stored = db.prepare('SELECT amount FROM cost_months WHERE book = ? AND kind = ? AND month = ?').get(book, input.kind, month)?.amount || 0;
        if (Math.round(stored * 100) !== Math.round(input.base * 100)) {
          const error = new Error('这个月在别处改过');
          error.status = 409;
          error.publicDetails = { current:stored, months:months() };
          throw error;
        }
      }
      const empty = input.amount === null || input.amount === undefined || input.amount === '' || input.amount === 0 || input.amount === '0';
      if (empty) db.prepare('DELETE FROM cost_months WHERE book = ? AND kind = ? AND month = ?').run(book, input.kind, month);
      else {
        db.prepare(`INSERT INTO cost_months(book, kind, month, amount, updated_at) VALUES(?, ?, ?, ?, ?)
          ON CONFLICT(book, kind, month) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`).run(book, input.kind, month, money(input.amount, '金额'), new Date().toISOString());
      }
      return { ok:true, months:months() };
    })
  };
}

module.exports = { createCostStore, costBooks:books };
