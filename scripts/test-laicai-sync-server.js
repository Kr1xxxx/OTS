#!/usr/bin/env node
// 同步到来财接进服务端：真实 mac-app/server.js，来财换成本机回环上的替身。
// - 没登录时这几个接口和别的一样关着；登录后默认不传；
// - 来财不回话时保存照样成功、不变慢；同步的表坏了保存也照样成功；
// - 同步的状态不进 /api/data、不动数据版本号，接口里不带登录令牌；
// - 导入（customerInference:false）和恢复备份以后停下，重新打开才传。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { freePortSync } = require('./helpers/free-port');
const { startLaicai, waitFor } = require('./helpers/laicai-stand-in');
const { spawnServer } = require('./helpers/start-server');

const email = 'info@example.com';
const loginToken = 'L'.repeat(43);
const order = (id, more = {}) => ({ id, num:`K-${id}`, client:'Test Buyer', amount:100, paidAmount:30, currency:'USD', stage:'production', orderType:'定金订单', createdAt:'2026-12-01', orderMonth:'2026-12', logs:[], shipments:[], attachments:[], ...more });

(async () => {
  const laicai = await startLaicai({ token:loginToken });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-laicai-server-'));
  const port = freePortSync();
  const token = `laicai-sync-${process.pid}`;
  const start = () => spawnServer({
    env:{ ...process.env, TRADE_APP_PORT:String(port), TRADE_APP_DATA_DIR:dataDir, TRADE_API_TOKEN:token, TRADE_APP_NO_OPEN:'1', TRADE_LOGIN_REQUIRED:'1', TRADE_LAICAI_URL:laicai.url, TRADE_LOGIN_ALLOWED_EMAILS:email, TRADE_LAICAI_SYNC_DELAY_MS:'20', TRADE_ATTACHMENT_CLEANUP_DELAY_MS:'1', TRADE_ATTACHMENT_CLEANUP_GAP_MS:'0' },
    stdio:'ignore'
  });
  let child = start();
  const stop = async () => { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); };
  const up = () => waitFor(() => fetch(`http://127.0.0.1:${port}/api/health`).then(res => res.ok, () => false), 'server starts');
  const request = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { method:body ? 'POST' : 'GET', headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json' }, ...(body ? { body:JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status:res.status, text, data:JSON.parse(text) };
  };
  const save = async (orders, more = {}) => {
    const { revision } = (await request('/api/data')).data;
    const res = await request('/api/save', { state:{ app:'trade-order-system', version:'t', data:{ orders, customers:{ 'Test Buyer':{ id:'c-1' } }, demoCleared:true, demoCustomersCleared:true } }, baseRevision:revision, ...more });
    assert.equal(res.status, 200, res.text);
    return res.data;
  };
  const status = async () => (await request('/api/laicai-sync')).data;
  try {
    await up();
    for (const [route, body] of [['/api/laicai-sync'], ['/api/laicai-sync/switch', { on:true }], ['/api/laicai-sync/trial', {}], ['/api/laicai-sync/answer', {}], ['/api/laicai-sync/retry', {}]]) {
      const res = await request(route, body);
      assert.deepEqual([res.status, res.data.code], [401, 'login_required'], route);
    }
    fs.writeFileSync(path.join(dataDir, 'secrets', 'company-login.json'), JSON.stringify({ email, name:'Kris', deviceId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', token:loginToken }));

    await save([order('a1')]);
    assert.deepEqual([(await status()).mode, laicai.calls.length], ['off', 0]);
    assert.equal((await request('/api/laicai-sync/switch', {})).status, 400);
    await request('/api/laicai-sync/switch', { on:true });

    // 来财收了请求不回话：保存不等它。
    laicai.reply = () => 'hang';
    await save([order('a1'), order('a2')]);
    await waitFor(() => laicai.calls.length === 1, 'the order is on its way');
    const started = Date.now();
    await save([order('a1'), order('a2', { note:'改了' }), order('a3')]);
    assert.ok(Date.now() - started < 3000, '来财不回话时保存变慢了');
    const answered = await status();
    assert.deepEqual([answered.sent, answered.waiting], [0, 2]);
    const { revision } = (await request('/api/data')).data;

    // 断开后自己再发。
    laicai.reply = () => null;
    laicai.dropAll();
    await waitFor(async () => (await status()).sent === 2, 'both orders arrive');
    assert.deepEqual([...laicai.orders.keys()].sort(), ['a2', 'a3']);
    assert.equal(laicai.orders.get('a2').order.note, '改了');
    const data = await request('/api/data');
    assert.equal(data.data.revision, revision, '同步不动数据版本号');
    assert.doesNotMatch(data.text, /laicai/i);
    const seen = await request('/api/laicai-sync');
    assert.ok(![seen.text, data.text, (await request('/api/login')).text].some(text => text.includes(loginToken)), '令牌不给页面');
    assert.equal((await request('/api/laicai-sync?order=a2')).data.order.state, 'sent');
    const trial = await request('/api/laicai-sync/trial', {});
    assert.equal(trial.status, 200, trial.text);

    // 恢复备份：先存一份，再加一张新单，然后恢复。
    const backup = (await request('/api/manual-backup', {})).data.name;
    await save([order('a1'), order('a2', { note:'改了' }), order('a3'), order('a4')]);
    await waitFor(async () => (await status()).sent === 3, 'a4 arrives');
    assert.equal((await request('/api/restore-backup', { name:backup })).status, 200);
    let now = await status();
    assert.deepEqual([now.mode, now.sent, now.deleted.map(item => item.id)], ['paused', 2, ['a4']]);
    const calls = laicai.sent().length;
    await request('/api/laicai-sync/switch', { on:true });

    // 导入：停下，导入进来的不传。
    await save([order('a1'), order('a2', { note:'改了' }), order('a3'), order('b1')], { customerInference:false });
    now = await status();
    assert.equal(now.mode, 'paused');
    await save([order('a1'), order('a2', { note:'改了' }), order('a3'), order('b1'), order('b2')]);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(laicai.sent().length, calls);
    await request('/api/laicai-sync/switch', { on:true });
    await waitFor(async () => (await status()).sent === 3, 'b2 arrives');
    assert.deepEqual(laicai.sent().slice(calls).map(item => item.id), ['b2']);

    // 导入的时候来财正好回了前一批的话：导入进来的一张也不能跟着传出去。
    const before = [order('a1'), order('a2', { note:'改了' }), order('a3'), order('b1'), order('b2')];
    for (let round = 0; round < 8; round++) {
      let answerNow;
      const answered = new Promise(resolve => { answerNow = resolve; });
      const asked = laicai.sent().length;
      laicai.reply = () => answered;
      await save([...before, order(`e${round}`)]);
      await waitFor(() => laicai.sent().length > asked, 'the changed order is on its way');
      laicai.reply = () => null;
      const imported = save(Array.from({ length:40 }, (_, index) => order(`i${round}-${index}`, { note:'x'.repeat(300) })), { customerInference:false });
      await new Promise(resolve => setTimeout(resolve, 2 + 3 * round));
      answerNow(null);
      await imported;
      await new Promise(resolve => setTimeout(resolve, 60));
      now = await status();
      assert.deepEqual([now.mode, now.waiting], ['paused', 0], `import ${round}`);
      await save(before);
      await request('/api/laicai-sync/switch', { on:true });
    }
    assert.deepEqual(laicai.sent().filter(item => item.id.startsWith('i')), [], '导入的订单不传');

    // 没传完就关了 OTS：再打开自己接着传。登录失效：停下，重新登录就接着传。
    const kept = [order('a1'), order('a2', { note:'改了' }), order('a3'), order('b1'), order('b2')];
    laicai.reply = () => ({ status:503 });
    await save([...kept, order('d1')]);
    await waitFor(async () => (await status()).problem === 'offline', 'offline');
    await stop();
    laicai.reply = () => null;
    child = start();
    await up();
    await waitFor(() => laicai.orders.has('d1'), 'd1 arrives after the restart');
    laicai.token = 'M'.repeat(43);
    await save([...kept, order('d1'), order('d2')]);
    await waitFor(async () => (await status()).problem === 'login', 'asks for a login');
    assert.equal((await request('/api/login/verify', { email, code:'135790' })).status, 200);
    await waitFor(() => laicai.orders.has('d2'), 'd2 arrives after the login');

    // 同步的表读不了：保存照样成功。
    const db = new DatabaseSync(path.join(dataDir, 'trade-order-system.sqlite'));
    // 服务可能正在记 d2 的结果：和软件自己的连接一样等一下，不马上报「database is locked」。
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('DROP TABLE laicai_sync_orders; DROP TABLE laicai_sync_meta;');
    db.close();
    await save([order('a1'), order('c1')]);
    assert.equal((await request('/api/health')).data.ok, true);
    console.log('Laicai sync server passed: closed before login, saves never wait, nothing leaks into the data, import and restore pause it.');
  } finally {
    await stop();
    laicai.close();
    fs.rmSync(dataDir, { recursive:true, force:true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
