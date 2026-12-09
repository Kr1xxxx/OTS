#!/usr/bin/env node
// 阿里费用的存储（mac-app/alibaba-cost-store.js）和 /api/alibaba-costs 接口：校验、增改删、撤销、别处改过、广告月份、恢复的备份里的坏行。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { createAlibabaCostStore } = require('../mac-app/alibaba-cost-store');

const root = path.resolve(__dirname, '..');
const serverFile = path.join(root, 'mac-app', 'server.js');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-order-alibaba-test-'));
const port = require('./helpers/free-port').freePortSync();
const baseUrl = `http://127.0.0.1:${port}`;
const apiToken = `alibaba-test-${process.pid}`;
const instanceNonce = `alibaba-instance-${process.pid}`;
let child = null;

const booth = { kind:'top', name:'human hair wigs', amount:36000, startsOn:'2024-06-01', endsOn:'2025-05-31', paidOn:'2024-05-26' };
const invalid = (fn, message) => assert.throws(fn, error => error.status === 400 && error.message === message, message);

function storeTests() {
  const db = new DatabaseSync(':memory:');
  const store = createAlibabaCostStore(db);
  assert.deepEqual(store.list(), { ok:true, items:[], ads:{} });

  const saved = store.save({ item:booth }).item;
  assert.match(saved.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual([saved.kind, saved.name, saved.amount, saved.startsOn, saved.endsOn, saved.paidOn, saved.note], ['top', 'human hair wigs', 36000, '2024-06-01', '2025-05-31', '2024-05-26', '']);
  assert.equal(saved.createdAt, saved.updatedAt);

  invalid(() => store.save({ item:{ ...booth, kind:'ads' } }), '类型无效');
  invalid(() => store.save({ item:{ ...booth, name:'  ' } }), '名称无效');
  invalid(() => store.save({ item:{ ...booth, amount:0 } }), '金额无效');
  invalid(() => store.save({ item:{ ...booth, amount:'1e3' } }), '金额无效');
  invalid(() => store.save({ item:{ ...booth, amount:10000000.01 } }), '金额无效');
  invalid(() => store.save({ item:{ ...booth, startsOn:'2024-02-30' } }), '计费开始无效');
  invalid(() => store.save({ item:{ ...booth, endsOn:'2024-05-31' } }), '计费结束不能早于开始');
  invalid(() => store.save({ item:{ ...booth, endsOn:'2029-06-01' } }), '计费周期不能超过 5 年');
  invalid(() => store.save({ item:{ ...booth, paidOn:'0202-01-01' } }), '付款日无效');
  assert.equal(store.save({ item:{ ...booth, amount:'29800.555', name:'出口通\n', kind:'base' } }).item.amount, 29800.56, 'cents, plain decimal text accepted');

  // Edit with the version the page saw; a stale version is a conflict that carries the current row.
  const edited = store.save({ item:{ ...saved, amount:30000 }, baseUpdatedAt:saved.updatedAt }).item;
  assert.equal(edited.amount, 30000);
  assert.ok(edited.updatedAt > saved.updatedAt, 'every write moves the version on');
  assert.equal(edited.createdAt, saved.createdAt);
  assert.throws(() => store.save({ item:{ ...saved, amount:1 }, baseUpdatedAt:saved.updatedAt }), error => error.status === 409 && error.publicDetails.current.amount === 30000);

  // Delete needs the current version; undo writes the same row back with its creation time.
  assert.throws(() => store.remove({ id:saved.id }), error => error.status === 428);
  assert.throws(() => store.remove({ id:saved.id, baseUpdatedAt:saved.updatedAt }), error => error.status === 409);
  const removed = store.remove({ id:saved.id, baseUpdatedAt:edited.updatedAt });
  assert.equal(removed.item.amount, 30000);
  assert.equal(store.list().items.length, 1);
  assert.throws(() => store.save({ item:{ ...edited, amount:2 }, baseUpdatedAt:edited.updatedAt }), error => error.status === 404, 'editing a row deleted elsewhere');
  const back = store.save({ item:removed.item, restore:true }).item;
  assert.deepEqual([back.id, back.amount, back.createdAt], [saved.id, 30000, saved.createdAt]);
  assert.throws(() => store.save({ item:removed.item, restore:true }), error => error.status === 409, 'undo cannot overwrite a row that is back');
  assert.deepEqual(store.list().items.map(item => item.startsOn), ['2024-06-01', '2024-06-01'], 'sorted by start');

  // Ads: one number a month; empty or 0 removes the month; months after this one are refused.
  assert.deepEqual(store.setAd({ month:'2024-03', amount:'7500' }).ads, { '2024-03':7500 });
  assert.deepEqual(store.setAd({ month:'2024-03', amount:8100.5 }).ads, { '2024-03':8100.5 });
  store.setAd({ month:'2024-01', amount:6200 });
  assert.deepEqual(Object.keys(store.list().ads), ['2024-01', '2024-03']);
  assert.deepEqual(store.setAd({ month:'2024-03', amount:'' }).ads, { '2024-01':6200 });
  assert.deepEqual(store.setAd({ month:'2024-01', amount:0 }).ads, {});
  invalid(() => store.setAd({ month:'2024-13', amount:1 }), '月份无效');
  invalid(() => store.setAd({ month:'2024-02', amount:-5 }), '广告费无效');
  invalid(() => store.setAd({ month:'2099-12', amount:5 }), '还没到这个月');

  // A restored backup brings rows that never went through save(): bad ones are left out when read.
  db.prepare(`INSERT INTO alibaba_costs(id, kind, name, amount, starts_on, ends_on, created_at, updated_at) VALUES
    ('bad-kind-01', 'x', 'a', 1, '2024-01-01', '2024-12-31', 'x', 'x'), ('bad-date-01', 'top', 'a', 1, '2024-01-01', 'soon', 'x', 'x'),
    ('backwards1', 'top', 'a', 1, '2024-05-01', '2024-01-01', 'x', 'x')`).run();
  db.prepare("INSERT INTO alibaba_ad_months(month, amount, updated_at) VALUES('garbage', 5, 'x')").run();
  assert.equal(store.list().items.length, 2);
  assert.deepEqual(store.list().ads, {});
  // Reopening an existing database keeps the rows.
  assert.equal(createAlibabaCostStore(db).list().items.length, 2);
  db.close();
}

async function serverTests() {
  child = spawn(process.execPath, [serverFile], {
    env:{ ...process.env, TRADE_APP_DATA_DIR:testDir, TRADE_APP_PORT:String(port), TRADE_APP_NO_OPEN:'1', TRADE_API_TOKEN:apiToken, TRADE_INSTANCE_NONCE:instanceNonce },
    stdio:['ignore', 'pipe', 'pipe']
  });
  await waitForHealth();
  assert.equal((await fetch(`${baseUrl}/api/alibaba-costs`)).status, 401, 'needs the session token');
  const plain = await fetch(`${baseUrl}/api/alibaba-costs/save`, { method:'POST', headers:{ Authorization:`Bearer ${apiToken}`, 'Content-Type':'text/plain' }, body:JSON.stringify({ item:booth }) });
  assert.equal(plain.status, 415, 'writes need JSON');
  assert.deepEqual(await request('/api/alibaba-costs'), { ok:true, items:[], ads:{} });
  const saved = await request('/api/alibaba-costs/save', { method:'POST', body:{ item:booth } });
  assert.equal(saved.item.name, 'human hair wigs');
  assert.ok(saved.backup, 'a write makes the automatic backup');
  const bad = await request('/api/alibaba-costs/save', { method:'POST', body:{ item:{ ...booth, amount:-1 } }, allowError:true });
  assert.deepEqual([bad.status, bad.data.message], [400, '金额无效']);
  const stale = await request('/api/alibaba-costs/save', { method:'POST', body:{ item:{ ...saved.item, amount:1 }, baseUpdatedAt:'2000-01-01T00:00:00.000Z' }, allowError:true });
  assert.equal(stale.status, 409);
  await request('/api/alibaba-costs/ad', { method:'POST', body:{ month:'2024-02', amount:4800 } });
  const removed = await request('/api/alibaba-costs/delete', { method:'POST', body:{ id:saved.item.id, baseUpdatedAt:saved.item.updatedAt } });
  assert.equal(removed.deleted, 1);
  const listed = await request('/api/alibaba-costs');
  assert.deepEqual([listed.items.length, listed.ads], [0, { '2024-02':4800 }]);
  // Never part of the order data the page saves and exports.
  const data = await request('/api/data');
  assert.ok(!JSON.stringify(data).includes('4800'), 'not in /api/data');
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
  console.log('Alibaba cost store test passed: validation, edit and delete versions, undo, ad months, rows from a restored backup, token/JSON guards, kept out of order data.');
})().catch(error => {
  console.error(`Alibaba cost store test failed: ${error.stack || error.message}`);
  process.exitCode = 1;
}).finally(async () => {
  await stopServer();
  try { fs.rmSync(testDir, { recursive:true, force:true }); } catch (_) {}
});
