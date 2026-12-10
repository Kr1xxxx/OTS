#!/usr/bin/env node
// 平台费用 / 公司成本的存储（mac-app/cost-store.js）和 /api/costs 接口：校验、两本账、每月固定、增改删、撤销、别处改过、按月填的格子、
// 恢复的备份里的坏行、第一版阿里费用表的搬家、每月固定不填结束日、两个窗口改同一个月。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { createCostStore } = require('../mac-app/cost-store');

const root = path.resolve(__dirname, '..');
const serverFile = path.join(root, 'mac-app', 'server.js');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-order-cost-test-'));
const port = require('./helpers/free-port').freePortSync();
const baseUrl = `http://127.0.0.1:${port}`;
const apiToken = `cost-test-${process.pid}`;
const instanceNonce = `cost-instance-${process.pid}`;
let child = null;

const booth = { kind:'top', name:'human hair wigs', amount:36000, startsOn:'2024-06-01', endsOn:'2025-05-31', paidOn:'2024-05-26' };
const invalid = (fn, message) => assert.throws(fn, error => error.status === 400 && error.message === message, message);

function storeTests() {
  const db = new DatabaseSync(':memory:');
  const store = createCostStore(db);
  const noMonths = { platform:{ ad:{} }, company:{ utility:{}, office:{}, travel:{}, misc:{} } };
  assert.deepEqual(store.list(), { ok:true, items:[], months:noMonths });

  const saved = store.save({ book:'platform', item:booth }).item;
  assert.match(saved.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual([saved.book, saved.kind, saved.per, saved.name, saved.amount, saved.startsOn, saved.endsOn, saved.paidOn, saved.note], ['platform', 'top', 'total', 'human hair wigs', 36000, '2024-06-01', '2025-05-31', '2024-05-26', '']);
  assert.equal(saved.createdAt, saved.updatedAt);

  invalid(() => store.save({ book:'shop', item:booth }), '账本无效');
  invalid(() => store.save({ book:'platform', item:{ ...booth, kind:'ads' } }), '类型无效');
  invalid(() => store.save({ book:'platform', item:{ ...booth, kind:'rent' } }), '类型无效');
  invalid(() => store.save({ book:'platform', item:{ ...booth, per:'month' } }), '记法无效');
  invalid(() => store.save({ book:'platform', item:{ ...booth, name:'  ' } }), '名称无效');
  invalid(() => store.save({ book:'platform', item:{ ...booth, amount:0 } }), '金额无效');
  invalid(() => store.save({ book:'platform', item:{ ...booth, amount:'1e3' } }), '金额无效');
  invalid(() => store.save({ book:'platform', item:{ ...booth, amount:10000000.01 } }), '金额无效');
  invalid(() => store.save({ book:'platform', item:{ ...booth, startsOn:'2024-02-30' } }), '计费开始无效');
  invalid(() => store.save({ book:'platform', item:{ ...booth, endsOn:'2024-05-31' } }), '计费结束不能早于开始');
  invalid(() => store.save({ book:'platform', item:{ ...booth, endsOn:'2029-06-01' } }), '计费周期不能超过 5 年');
  invalid(() => store.save({ book:'platform', item:{ ...booth, paidOn:'0202-01-01' } }), '付款日无效');
  assert.equal(store.save({ book:'platform', item:{ ...booth, amount:'29800.555', name:'出口通\n', kind:'base' } }).item.amount, 29800.56, 'cents, plain decimal text accepted');

  // Company costs: fixed per month or prepaid; a row stays in its own book.
  const rent = store.save({ book:'company', item:{ kind:'rent', per:'month', name:'办公室', amount:5000, startsOn:'2024-01-01', endsOn:'2024-12-31' } }).item;
  assert.deepEqual([rent.book, rent.kind, rent.per], ['company', 'rent', 'month']);
  invalid(() => store.save({ book:'company', item:{ ...rent, id:undefined, per:'week' } }), '记法无效');
  invalid(() => store.save({ book:'company', item:{ ...rent, id:undefined, kind:'base' } }), '类型无效');
  assert.throws(() => store.save({ book:'platform', item:{ ...rent, kind:'base', per:'total' } }), error => error.status === 409, 'an id cannot move to another book');
  // Fixed monthly may leave the end open (stored as ''); a yearly fee or a prepaid one may not.
  const open = store.save({ book:'company', item:{ kind:'salary', per:'month', name:'跟单 1 人', amount:6500, startsOn:'2024-04-01' } }).item;
  assert.equal(open.endsOn, '');
  const reopened = store.save({ book:'company', item:{ ...open, endsOn:'' }, baseUpdatedAt:open.updatedAt }).item;
  assert.equal(reopened.endsOn, '');
  assert.equal(store.save({ book:'company', item:{ ...reopened, endsOn:'2024-12-31' }, baseUpdatedAt:reopened.updatedAt }).item.endsOn, '2024-12-31', 'an end can be filled in later');
  invalid(() => store.save({ book:'company', item:{ kind:'rent', per:'total', name:'仓库', amount:1200, startsOn:'2024-01-01', endsOn:'' } }), '计费结束无效');
  invalid(() => store.save({ book:'platform', item:{ ...booth, endsOn:undefined } }), '计费结束无效');
  store.remove({ id:open.id, baseUpdatedAt:store.list().items.find(item => item.id === open.id).updatedAt });

  // Edit with the version the page saw; a stale version is a conflict that carries the current row.
  const edited = store.save({ book:'platform', item:{ ...saved, amount:30000 }, baseUpdatedAt:saved.updatedAt }).item;
  assert.equal(edited.amount, 30000);
  assert.ok(edited.updatedAt > saved.updatedAt, 'every write moves the version on');
  assert.equal(edited.createdAt, saved.createdAt);
  assert.throws(() => store.save({ book:'platform', item:{ ...saved, amount:1 }, baseUpdatedAt:saved.updatedAt }), error => error.status === 409 && error.publicDetails.current.amount === 30000);

  // Delete needs the current version; undo writes the same row back with its creation time.
  assert.throws(() => store.remove({ id:saved.id }), error => error.status === 428);
  assert.throws(() => store.remove({ id:saved.id, baseUpdatedAt:saved.updatedAt }), error => error.status === 409);
  const removed = store.remove({ id:saved.id, baseUpdatedAt:edited.updatedAt });
  assert.equal(removed.item.amount, 30000);
  assert.equal(store.list().items.length, 2);
  assert.throws(() => store.save({ book:'platform', item:{ ...edited, amount:2 }, baseUpdatedAt:edited.updatedAt }), error => error.status === 404, 'editing a row deleted elsewhere');
  const back = store.save({ book:'platform', item:removed.item, restore:true }).item;
  assert.deepEqual([back.id, back.amount, back.createdAt], [saved.id, 30000, saved.createdAt]);
  assert.throws(() => store.save({ book:'platform', item:removed.item, restore:true }), error => error.status === 409, 'undo cannot overwrite a row that is back');
  assert.deepEqual(store.list().items.map(item => item.startsOn), ['2024-01-01', '2024-06-01', '2024-06-01'], 'sorted by start');

  // Month cells: one number per book, kind and month; empty or 0 removes it; months after this one are refused.
  assert.deepEqual(store.setMonth({ book:'platform', kind:'ad', month:'2024-03', amount:'7500' }).months.platform.ad, { '2024-03':7500 });
  assert.deepEqual(store.setMonth({ book:'platform', kind:'ad', month:'2024-03', amount:8100.5 }).months.platform.ad, { '2024-03':8100.5 });
  store.setMonth({ book:'platform', kind:'ad', month:'2024-01', amount:6200 });
  store.setMonth({ book:'company', kind:'utility', month:'2024-01', amount:830 });
  assert.deepEqual(Object.keys(store.list().months.platform.ad), ['2024-01', '2024-03']);
  assert.deepEqual(store.list().months.company.utility, { '2024-01':830 }, 'same month in another book and kind is its own cell');
  assert.deepEqual(store.setMonth({ book:'platform', kind:'ad', month:'2024-03', amount:'' }).months.platform.ad, { '2024-01':6200 });
  assert.deepEqual(store.setMonth({ book:'platform', kind:'ad', month:'2024-01', amount:0 }).months.platform.ad, {});
  invalid(() => store.setMonth({ book:'platform', kind:'utility', month:'2024-01', amount:1 }), '类型无效');
  invalid(() => store.setMonth({ book:'platform', kind:'ad', month:'2024-13', amount:1 }), '月份无效');
  invalid(() => store.setMonth({ book:'platform', kind:'ad', month:'2024-02', amount:-5 }), '金额无效');
  invalid(() => store.setMonth({ book:'platform', kind:'ad', month:'2099-12', amount:5 }), '还没到这个月');
  // base = what the page saw when it opened the cell: another window wrote first → 409 with the number there now, nothing written.
  store.setMonth({ book:'platform', kind:'ad', month:'2024-05', amount:900, base:0 });
  assert.throws(() => store.setMonth({ book:'platform', kind:'ad', month:'2024-05', amount:950, base:0 }),
    error => error.status === 409 && error.publicDetails.current === 900 && error.publicDetails.months.platform.ad['2024-05'] === 900);
  assert.equal(store.list().months.platform.ad['2024-05'], 900);
  assert.deepEqual(store.setMonth({ book:'platform', kind:'ad', month:'2024-05', amount:'', base:900 }).months.platform.ad, {});
  assert.throws(() => store.setMonth({ book:'platform', kind:'ad', month:'2024-05', amount:1, base:900 }), error => error.status === 409 && error.publicDetails.current === 0);
  invalid(() => store.setMonth({ book:'platform', kind:'ad', month:'2024-05', amount:1, base:-1 }), '原来的数无效');
  invalid(() => store.setMonth({ book:'platform', kind:'ad', month:'2024-05', amount:1, base:'0' }), '原来的数无效');

  // A restored backup brings rows that never went through save(): bad ones are left out when read.
  db.prepare(`INSERT INTO cost_items(id, book, kind, per, name, amount, starts_on, ends_on, created_at, updated_at) VALUES
    ('bad-kind-01', 'platform', 'x', 'total', 'a', 1, '2024-01-01', '2024-12-31', 'x', 'x'), ('bad-date-01', 'platform', 'top', 'total', 'a', 1, '2024-01-01', 'soon', 'x', 'x'),
    ('backwards1', 'platform', 'top', 'total', 'a', 1, '2024-05-01', '2024-01-01', 'x', 'x'), ('bad-book-01', 'shop', 'top', 'total', 'a', 1, '2024-01-01', '2024-02-01', 'x', 'x'),
    ('bad-per-001', 'platform', 'top', 'month', 'a', 1, '2024-01-01', '2024-02-01', 'x', 'x'), ('open-total1', 'company', 'rent', 'total', 'a', 1, '2024-01-01', '', 'x', 'x'),
    ('open-month1', 'company', 'rent', 'month', 'a', 1, '2024-01-01', '', 'x', 'x')`).run();
  db.prepare("INSERT INTO cost_months(book, kind, month, amount, updated_at) VALUES('platform', 'ad', 'garbage', 5, 'x'), ('shop', 'ad', '2024-01', 5, 'x')").run();
  assert.deepEqual(store.list().items.map(item => item.id).filter(id => id.startsWith('open-')), ['open-month1'], 'an open end is fine only for fixed monthly');
  assert.equal(store.list().items.length, 4);
  assert.deepEqual(store.list().months.platform.ad, {});
  // Reopening an existing database keeps the rows.
  assert.equal(createCostStore(db).list().items.length, 4);
  db.close();

  // The first version (阿里费用) kept its own two tables: opening such a database moves them over and drops them.
  const old = new DatabaseSync(':memory:');
  old.exec(`CREATE TABLE alibaba_costs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, amount REAL NOT NULL CHECK(amount > 0), starts_on TEXT NOT NULL,
      ends_on TEXT NOT NULL, paid_on TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE alibaba_ad_months (month TEXT PRIMARY KEY, amount REAL NOT NULL CHECK(amount > 0), updated_at TEXT NOT NULL);
    INSERT INTO alibaba_costs VALUES('legacy-0001', 'base', '出口通', 29800, '2024-03-15', '2025-03-14', '2024-03-10', '', '2024-03-10T00:00:00.000Z', '2024-03-10T00:00:00.000Z');
    INSERT INTO alibaba_ad_months VALUES('2024-04', 5100, '2024-05-01T00:00:00.000Z');`);
  const moved = createCostStore(old).list();
  assert.deepEqual(moved.items.map(item => [item.id, item.book, item.kind, item.per, item.amount, item.paidOn, item.updatedAt]), [['legacy-0001', 'platform', 'base', 'total', 29800, '2024-03-10', '2024-03-10T00:00:00.000Z']]);
  assert.deepEqual(moved.months.platform.ad, { '2024-04':5100 });
  assert.equal(old.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'alibaba_%'").get().n, 0, 'old tables are gone');
  old.close();
}

async function serverTests() {
  child = spawn(process.execPath, [serverFile], {
    env:{ ...process.env, TRADE_APP_DATA_DIR:testDir, TRADE_APP_PORT:String(port), TRADE_APP_NO_OPEN:'1', TRADE_API_TOKEN:apiToken, TRADE_INSTANCE_NONCE:instanceNonce },
    stdio:['ignore', 'pipe', 'pipe']
  });
  await waitForHealth();
  assert.equal((await fetch(`${baseUrl}/api/costs`)).status, 401, 'needs the session token');
  const plain = await fetch(`${baseUrl}/api/costs/save`, { method:'POST', headers:{ Authorization:`Bearer ${apiToken}`, 'Content-Type':'text/plain' }, body:JSON.stringify({ book:'platform', item:booth }) });
  assert.equal(plain.status, 415, 'writes need JSON');
  const empty = await request('/api/costs');
  assert.deepEqual([empty.ok, empty.items, empty.months.platform.ad], [true, [], {}]);
  const saved = await request('/api/costs/save', { method:'POST', body:{ book:'platform', item:booth } });
  assert.equal(saved.item.name, 'human hair wigs');
  assert.ok(saved.backup, 'a write makes the automatic backup');
  const bad = await request('/api/costs/save', { method:'POST', body:{ book:'platform', item:{ ...booth, amount:-1 } }, allowError:true });
  assert.deepEqual([bad.status, bad.data.message], [400, '金额无效']);
  const stale = await request('/api/costs/save', { method:'POST', body:{ book:'platform', item:{ ...saved.item, amount:1 }, baseUpdatedAt:'2000-01-01T00:00:00.000Z' }, allowError:true });
  assert.equal(stale.status, 409);
  await request('/api/costs/month', { method:'POST', body:{ book:'platform', kind:'ad', month:'2024-02', amount:4800, base:0 } });
  const raced = await request('/api/costs/month', { method:'POST', body:{ book:'platform', kind:'ad', month:'2024-02', amount:5000, base:0 }, allowError:true });
  assert.deepEqual([raced.status, raced.data.current, raced.data.months.platform.ad['2024-02']], [409, 4800, 4800], 'a month changed elsewhere comes back with the number there now');
  await request('/api/costs/save', { method:'POST', body:{ book:'company', item:{ kind:'salary', per:'month', name:'业务 2 人', amount:16000, startsOn:'2024-01-01', endsOn:'2024-12-31' } } });
  const removed = await request('/api/costs/delete', { method:'POST', body:{ id:saved.item.id, baseUpdatedAt:saved.item.updatedAt } });
  assert.equal(removed.deleted, 1);
  const listed = await request('/api/costs');
  assert.deepEqual([listed.items.map(item => item.book), listed.months.platform.ad], [['company'], { '2024-02':4800 }]);
  // Never part of the order data the page saves and exports.
  const data = await request('/api/data');
  assert.ok(!JSON.stringify(data).includes('4800') && !JSON.stringify(data).includes('业务 2 人'), 'not in /api/data');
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
  storeTests();
  await serverTests();
  console.log('Cost store test passed: validation, two books, fixed monthly, edit and delete versions, undo, month cells and their base check, open-ended fixed monthly, rows from a restored backup, old-table move, token/JSON guards, kept out of order data.');
})().catch(error => {
  console.error(`Cost store test failed: ${error.stack || error.message}`);
  process.exitCode = 1;
}).finally(async () => {
  await stopServer();
  try { fs.rmSync(testDir, { recursive:true, force:true }); } catch (_) {}
});
