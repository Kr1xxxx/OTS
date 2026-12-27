#!/usr/bin/env node
// 设置 › 同步到来财，和订单抽屉里那一行：真实服务端 + 真实页面，来财换成本机回环上的替身。
// - 默认关着；试跑关着也能用，几组数字和展开的订单对得上，什么都没传；
// - 打开后老单不传，新单存好就传；订单抽屉只在开着时有那一行；
// - 要选的订单：选客户、是不是同一张、用哪边的、来财没收，各点一次按钮就处理掉；
// - 登录失效写「请重新登录」，按钮走退出登录的确认；数据整份换过后停下。
// LAICAI_SHOTS=目录：把几种样子截下来（平时不截）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { launchBrowser, h } = require('./helpers/board-page');
const { freePortSync } = require('./helpers/free-port');
const { startLaicai, waitFor } = require('./helpers/laicai-stand-in');

const root = path.resolve(__dirname, '..');
const email = 'info@example.com';
const today = new Date().toISOString().slice(0, 10);
const order = (id, client, more = {}) => ({
  id, num:`K2612${id.slice(-4)}`, client, country:'🇺🇸 美国 United States', amount:860, paidAmount:300, currency:'USD', stage:'production', orderType:'定金订单', productType:'睫毛', paymentChannel:'Paypal',
  owner:'Kris', createdAt:today, orderMonth:today.slice(0, 7), updated:`${today} 10:00`, logs:[], shipments:[], attachments:[], ...more
});
const shots = process.env.LAICAI_SHOTS || '';

(async () => {
  const laicai = await startLaicai();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-laicai-ui-'));
  fs.mkdirSync(path.join(dataDir, 'secrets'));
  fs.writeFileSync(path.join(dataDir, 'secrets', 'company-login.json'), JSON.stringify({ email, name:'Kris', deviceId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', token:laicai.token }));
  const port = freePortSync();
  const token = `laicai-ui-${process.pid}`;
  const url = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(root, 'mac-app', 'server.js')], {
    env:{ ...process.env, TRADE_APP_PORT:String(port), TRADE_APP_DATA_DIR:dataDir, TRADE_API_TOKEN:token, TRADE_APP_NO_OPEN:'1', TRADE_LOGIN_REQUIRED:'1', TRADE_LAICAI_URL:laicai.url, TRADE_LOGIN_ALLOWED_EMAILS:email, TRADE_LAICAI_SYNC_DELAY_MS:'20' },
    stdio:'ignore'
  });
  const api = async (route, body) => {
    const res = await fetch(url + route, { method:body ? 'POST' : 'GET', headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json' }, ...(body ? { body:JSON.stringify(body) } : {}) });
    const data = await res.json();
    assert.ok(res.ok, `${route}: ${data.message}`);
    return data;
  };
  let browser;
  try {
    await waitFor(() => fetch(`${url}/api/health`).then(res => res.ok, () => false), 'server starts');
    const old = [order('o1700000000001', 'Rosewood Beauty'), order('o1700000000002', 'Lash Harbor'), order('o1700000000003', 'Studio Nine', { stage:'shipment' }), order('o1700000000004', 'Velvet Room')];
    await api('/api/save', { state:{ app:'trade-order-system', version:'t', data:{ orders:old, customers:{}, demoCleared:true, demoCustomersCleared:true } }, baseRevision:(await api('/api/data')).revision });

    browser = await launchBrowser();
    const context = await browser.newContext({ viewport:{ width:1440, height:900 }, locale:'zh-CN', ...(shots ? { deviceScaleFactor:2 } : {}) });
    await context.addInitScript(() => { try { localStorage.setItem('ots-greet-v1', new Date().toISOString().slice(0, 10)); } catch (_) {} });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${url}/trade-order-system.html?token=${token}`);
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    const shot = async name => {
      if (!shots) return;
      await page.evaluate(() => document.querySelectorAll('#toast .toast-item').forEach(el => el.remove()));
      await page.mouse.move(1430, 890);
      await h.quiet(page);
      await page.screenshot({ path:path.join(shots, `${name}.png`) });
    };
    const line = text => page.waitForFunction(text => document.getElementById('laicaiLine').textContent === text, text);
    const addOrder = item => page.evaluate(async item => { state.orders.push(normalizeActiveOrder(item)); render(); await flushPendingSave(); }, item);
    const openSection = () => page.evaluate(() => { setPage('settings'); uiSettingsTab('laicai'); });

    // 1. 关着。
    await page.evaluate(() => setPage('settings'));
    await page.click('[data-settings-tab="laicai"]');
    await line('关着，什么都不传');
    assert.equal(await page.isChecked('#laicaiSwitch'), false);
    assert.equal((await page.textContent('#laicaiOrders')).trim(), '');
    await shot('1-off');
    await page.evaluate(() => openOrderDetail('o1700000000001'));
    await page.waitForTimeout(300);
    assert.equal(await page.isVisible('[data-laicai-line]'), false, '关着时订单抽屉没有那一行');
    await page.evaluate(() => closeOrderDetail());

    // 2. 试跑：几组数字、展开看是哪张，什么都没传。
    const people = [{ id:'7', name:'Lash Harbor', country:'美国', where:'live' }, { id:'8', name:'Lash Harbor LLC', country:'加拿大', where:'live' }];
    const alike = [{ num:'KL2612-031', created_at:'2026-12-12', amount:860, currency:'USD', owner:'Kris' }];
    laicai.rule = item => ({
      o1700000000002:{ status:'customer_choice', candidates:people },
      o1700000000003:{ status:'possible_duplicate', candidates:alike },
      o1700000000004:{ status:'refused', error:'num_taken', message:'订单号已经被另一张单用了' }
    })[item.id] || null;
    await page.click('#laicaiTrialBtn');
    await page.waitForSelector('#laicaiTrial details');
    assert.deepEqual(await page.$$eval('#laicaiTrial summary', list => list.map(el => el.textContent)), ['来财里没有，会新建 · 1 张', '可能来财里已经有 · 1 张', '要选是哪位客户 · 1 张', '来财不收 · 1 张']);
    await h.quiet(page);
    for (const summary of await page.$$('#laicaiTrial summary')) await summary.click();
    assert.match(await page.textContent('#laicaiTrial'), /像 KL2612-031/);
    assert.match(await page.textContent('#laicaiTrial'), /订单号已经被另一张单用了/);
    assert.equal(laicai.sent().length, 0);
    await shot('3-trial');

    // 3. 打开：老单不传，新单传。
    laicai.rule = () => null;
    await h.quiet(page);
    await page.click('.settings-panel.active .pick-switch');
    await line('开着，有新的正式订单就传');
    await addOrder(order('o1700000000005', 'Northline Studio'));
    await addOrder(order('o1700000000006', 'Amber & Co'));
    await openSection();
    await line('已同步 2 张');
    assert.deepEqual(laicai.sent().map(item => item.id).sort(), ['o1700000000005', 'o1700000000006']);
    await page.evaluate(() => { document.getElementById('laicaiTrial').innerHTML = ''; });
    await shot('2-on-synced');
    await page.evaluate(() => openOrderDetail('o1700000000005'));
    await page.waitForFunction(() => document.querySelector('[data-laicai-line]').textContent === '已同步到来财');
    if (shots) await page.evaluate(() => document.querySelector('[data-laicai-line]').scrollIntoView({ block:'center' }));
    await shot('7-drawer');
    await page.evaluate(() => { closeOrderDetail(); openOrderDetail('o1700000000001'); });
    await page.waitForFunction(() => document.querySelector('[data-laicai-line]').textContent === '打开同步以前的订单，不传到来财');
    await page.evaluate(() => closeOrderDetail());

    // 4. 要选的：抽屉里能点过去，各点一下就好。
    laicai.rule = item => item.num.endsWith('0007') ? (item.pick ? null : { status:'customer_choice', candidates:[...people, { id:'9', name:'Lash Harbor', country:'英国', where:'pool' }] })
      : item.num.endsWith('0008') ? (item.create_anyway ? null : { status:'possible_duplicate', candidates:alike })
        : item.num.endsWith('0009') ? (item.keep_lai ? null : { status:'conflict', conflicts:[{ field:'amount', ots:860, lai:900 }, { field:'stage', ots:'paid', lai:'shipment' }] })
          : item.num.endsWith('0010') && !laicai.freed ? { status:'refused', error:'num_taken', message:'订单号已经被另一张单用了' } : null;
    await addOrder(order('o1700000000007', 'Lash Harbor'));
    await addOrder(order('o1700000000008', 'Studio Nine'));
    await openSection();
    await line('已同步 2 张，还有 2 张没传上去');
    await page.waitForFunction(() => document.querySelectorAll('.laicai-ask').length === 2);
    await shot('4-answers');
    if (shots) {
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await shot('6-answers-dark');
      await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    }
    assert.ok(await page.evaluate(() => {
      const button = document.querySelector('[data-laicai-customer="8"]');
      const text = button.textContent;
      button.textContent = 'A very long company name '.repeat(12);
      const inside = button.getBoundingClientRect().right <= button.closest('.settings-panel').getBoundingClientRect().right;
      button.textContent = text;
      return inside;
    }), '客户名字很长时按钮不伸出去');
    await page.evaluate(() => { setPage('dashboard'); openOrderDetail('o1700000000007'); });
    await page.waitForSelector('[data-laicai-open]');
    assert.match(await page.textContent('[data-laicai-line]'), /没传完，要你选一下/);
    await h.quiet(page);
    await page.click('[data-laicai-open]');
    await page.waitForSelector('[data-laicai-customer="8"]', { state:'visible' });
    assert.equal(await page.$('[data-laicai-customer="9"]'), null, '公海里的客户不能直接选');
    const ask = (id, choice) => `.laicai-ask[data-laicai-order="${id}"] [data-laicai-choice="${choice}"]`;
    await h.quiet(page);
    await page.click('[data-laicai-customer="8"]');
    await line('已同步 3 张，还有 1 张没传上去');
    assert.deepEqual(laicai.sent().at(-1).pick, { customer_id:'8' });
    await page.dblclick(ask('o1700000000008', 'same'));
    await line('已同步 3 张');
    assert.doesNotMatch(await page.textContent('#toast'), /没有改成/, '连点两下只算一次');
    await addOrder(order('o1700000000009', 'Velvet Room'));
    await addOrder(order('o1700000000010', 'Rosewood Beauty'));
    await openSection();
    await page.waitForFunction(() => document.querySelectorAll('.laicai-ask').length === 2);
    assert.match(await page.textContent('.laicai-ask[data-laicai-order="o1700000000009"]'), /订单金额：OTS 是 860，来财是 900.*阶段：OTS 是 生产中，来财是 已发货/);
    assert.equal(await page.isVisible(ask('o1700000000009', 'ots')), true);
    // 来财锁住的：写清楚；全锁住就只剩「以来财为准」。
    const asked = conflicts => page.evaluate(conflicts => laicaiAskHtml({ id:'x', num:'1', client:'A', ask:'conflict', conflicts }), conflicts);
    const note = { field:'note', ots:'a', lai:'b' };
    const amount = { field:'amount', ots:1, lai:2, locked:true };
    assert.match(await asked([note, amount]), /来财是 2（只能以来财为准）.*用 OTS 的/);
    assert.doesNotMatch(await asked([amount]), /用 OTS 的/);
    // 顶栏的小眼睛：开着这一页时点，这里的金额也马上藏起来、再点回来。
    await page.click('#amountsBtn');
    await page.waitForFunction(() => /订单金额：OTS 是 ••••，来财是 ••••.*阶段：OTS 是 生产中/.test(document.querySelector('.laicai-ask[data-laicai-order="o1700000000009"]').textContent));
    assert.doesNotMatch(await page.evaluate(() => document.getElementById('laicaiTrial').innerText), /\$/);
    await page.click('#amountsBtn');
    await page.waitForFunction(() => /OTS 是 860，来财是 900/.test(document.getElementById('laicaiOrders').textContent));
    await h.quiet(page);
    await page.click(ask('o1700000000009', 'laicai'));
    await line('已同步 4 张，还有 1 张没传上去');
    assert.deepEqual(laicai.sent().at(-1).keep_lai, ['amount', 'stage']);
    assert.equal(await page.isVisible(ask('o1700000000010', 'same')), true, '来财里有同号的单，可以说是同一张');
    laicai.freed = true;
    await page.click(ask('o1700000000010', 'retry'));
    await line('已同步 5 张');
    assert.equal(await page.$('.laicai-ask'), null);

    // 5. OTS 里删了的列在一组里。
    await page.evaluate(async () => { state.trashOrders.push({ ...state.orders.pop(), trashedAt:nowText() }); render(); await flushPendingSave(); });
    await openSection();
    await page.waitForFunction(() => /OTS 里已删，来财还在 · 1 张/.test(document.getElementById('laicaiOrders').textContent));

    // 6. 登录失效：停下，写清楚；按钮就是退出登录的那一步确认。
    laicai.token = 'M'.repeat(43);
    await addOrder(order('o1700000000011', 'Amber & Co'));
    await openSection();
    await line('请重新登录');
    await shot('5-login-again');
    await h.quiet(page);
    await page.click('#laicaiLineBtn');
    await page.waitForSelector('#confirmOkBtn', { state:'visible' });
    assert.equal(await page.getByText('退出登录？').isVisible(), true);
    await page.keyboard.press('Escape');

    // 7. 整份换过数据：停下，写明原因。
    await page.evaluate(() => macReplaceState(JSON.parse(JSON.stringify(state))));
    await openSection();
    await page.waitForFunction(() => document.getElementById('laicaiLine').textContent.startsWith('停下了'));
    assert.equal(await page.isChecked('#laicaiSwitch'), false);

    assert.deepEqual(errors, []);
    console.log('Laicai sync page passed: off by default, trial, new orders only, every question answered with one click, drawer line, login again, paused after a replace.');
  } finally {
    if (browser) await browser.close();
    server.kill('SIGTERM');
    await new Promise(resolve => server.once('exit', resolve));
    laicai.close();
    fs.rmSync(dataDir, { recursive:true, force:true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
