#!/usr/bin/env node
// 收款记录和旧数据、另一个窗口、旧版本。真实 mac-app/server.js（临时数据目录、真实 SQLite）+ 真实页面，数据都是编的。
// - 升级前的数据目录、升级前的备份、升级前导出的文件：读进来后每张单的已收、待收和各处合计一分不差；打开软件自己不存；
// - 两个窗口给同一张单各记一笔：两笔都在，已收是两笔的和；合起来超过订单金额才来问；
// - 换回旧版本改过已收（旧版本不认收款记录，原样带着旧的那份）再升级：以已收为准，各笔重新对齐；
// - 合并导入升级前的文件：这边已经一笔一笔记过的不换成一笔总数。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { launchBrowser, h } = require('./helpers/board-page');
const { freePortSync } = require('./helpers/free-port');
const { confirmText } = require('./helpers/confirm-dialog');

const root = path.resolve(__dirname, '..');
const token = 'order-payments-upgrade-ui-test-token';
const order = (id, amount, paidAmount, extra = {}) => ({
  id, num:`K${id.toUpperCase()}`, client:`Client ${id[0]}`, amount, paidAmount, orderType:'定金订单', depositAmount:300, depositPercent:30, stage:'production',
  currency:'USD', logisticsStatus:'未发货', createdAt:'2020-03-02', orderMonth:'2020-03', updated:'2020-05-06 09:00', logs:[], productType:'假发', paymentChannel:'PayPal',
  owner:'未分配', country:'🇺🇸 美国 United States', shipments:[], attachments:[], ...extra
});
// 升级前的数据：没有 payments。带分的、收齐的、没收过的、已发货还欠的、报价单、草稿、垃圾箱和已删除的都有。
const fixture = {
  orders:[
    order('a1', 1000, 300), order('a2', 1234.56, 1234.56, { stage:'done' }), order('b1', 99.99, 33.33, { stage:'shipment', logisticsStatus:'运输中', createdAt:'2020-04-02', orderMonth:'2020-04' }),
    order('b2', 500, 0), order('c1', 800, 240.1, { stage:'quote' }), order('c2', 700, 100, { isDraft:true })
  ],
  trashOrders:[], deletedOrders:[order('d1', 450, 150.5, { deletedAt:'2020-06-01 10:00' })],
  customers:Object.fromEntries(['a', 'b', 'c', 'd'].map(key => [`Client ${key}`, { client:`Client ${key}`, note:'made up' }])),
  doneTasks:{}, demoCleared:true, demoCustomersCleared:true
};
const cents = value => Math.round(Number(value) * 100);
const paidOf = orders => Object.fromEntries(orders.map(o => [o.id, [cents(o.amount), cents(o.paidAmount)]]));
// 按升级前的数据手算：报价单和草稿不算业绩。
const counted = fixture.orders.filter(o => o.stage !== 'quote' && !o.isDraft);
const formal = fixture.orders.filter(o => !o.isDraft);
const paidSum = orders => orders.reduce((sum, o) => sum + cents(o.paidAmount), 0);
const expected = {
  orders:paidOf(fixture.orders), deleted:paidOf(fixture.deletedOrders),
  total:counted.reduce((sum, o) => sum + cents(o.amount), 0), paid:paidSum(counted),
  due:counted.reduce((sum, o) => sum + cents(o.amount) - cents(o.paidAmount), 0)
};
const recorded = [{ id:'p1', amount:300, date:'2020-03-05', channel:'PayPal', note:'' }, { id:'p2', amount:200.5, date:'2020-04-05', channel:'TT', note:'' }];

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-order-payments-'));
  fs.writeFileSync(path.join(dataDir, 'trade-order-data.json'), JSON.stringify({ app:'trade-order-system', version:1, data:fixture }));
  const port = freePortSync();
  const url = `http://127.0.0.1:${port}`;
  const env = { ...process.env, TRADE_APP_PORT:String(port), TRADE_APP_DATA_DIR:dataDir, TRADE_API_TOKEN:token, TRADE_APP_NO_OPEN:'1', DHL_API_KEY:'', FEDEX_CLIENT_ID:'', FEDEX_CLIENT_SECRET:'' };
  const server = spawn(process.execPath, [path.join(root, 'mac-app', 'server.js')], { env, stdio:'ignore' });
  let browser;
  try {
    let ready = false;
    for (let i = 0; i < 200 && !ready; i++) {
      try { ready = (await fetch(`${url}/api/health`)).ok; } catch (_) { await new Promise(r => setTimeout(r, 50)); }
    }
    assert.ok(ready, 'server starts');
    const api = async (route, body) => {
      const response = await fetch(url + route, { method:body ? 'POST' : 'GET', headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json' }, ...(body ? { body:JSON.stringify(body) } : {}) });
      return { status:response.status, data:await response.json() };
    };
    const read = async () => (await api('/api/data')).data;
    const dbOrder = async id => (await read()).data.orders.find(o => o.id === id);
    // 直接写库：放进某个版本会留下的数据。
    const write = async change => {
      const current = await read();
      const data = JSON.parse(JSON.stringify(current.data));
      change(data);
      const saved = await api('/api/save', { state:{ app:current.app, version:current.version, data }, baseRevision:current.revision });
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
    };
    const setOrder = (id, values) => write(data => {
      const target = data.orders.find(o => o.id === id);
      Object.entries(values).forEach(([key, value]) => { if (value === undefined) delete target[key]; else target[key] = value; });
    });

    browser = await launchBrowser();
    const context = await browser.newContext({ viewport:{ width:1440, height:920 } });
    await context.addInitScript(() => { try { localStorage.setItem('ots-greet-v1', new Date().toISOString().slice(0, 10)); } catch (_) {} });
    const errors = [];
    const dialogs = [];
    // 后台换成最新数据（回到窗口、每 45 秒）和自动取汇率（取到会自己存一次，也会引出一次合并）先关掉：什么时候换进来由下面的步骤自己定。
    const openPage = async () => {
      const page = await context.newPage();
      await page.route('**/api/revision', route => route.abort());
      await page.route('**/api/usd-cny-rate', route => route.abort());
      page.on('pageerror', error => errors.push(error.message));
      page.on('dialog', dialog => { dialogs.push(dialog.message()); dialog.dismiss().catch(() => {}); });
      await page.goto(`${url}/trade-order-system.html?token=${token}`);
      await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
      return page;
    };
    const figures = async page => {
      const seen = await page.evaluate(() => {
        const pick = list => list.map(({ id, amount, paidAmount, payments }) => ({ id, amount, paidAmount, payments }));
        const revenue = state.orders.filter(isRevenueOrder);
        const sum = (sheet, label) => {
          const [header, ...rows] = exportSheetTable(sheet).rows;
          return rows.reduce((total, row) => total + Number(row[header.indexOf(label)] || 0), 0);
        };
        return {
          orders:pick(state.orders), deleted:pick(state.deletedOrders), total:usdTotal(revenue), paid:usdPaidTotal(revenue), due:usdDueTotal(revenue),
          receipts:amountReceipts(null).reduce((total, item) => total + item.usd, 0), exported:[sum('orders', '已收'), sum('customers', '已收 USD'), sum('customers', '待收 USD')]
        };
      });
      [...seen.orders, ...seen.deleted].forEach(o => assert.equal(cents((o.payments || []).reduce((sum, p) => sum + p.amount, 0)), cents(o.paidAmount), `${o.id}：已收等于各笔加起来`));
      return seen;
    };
    const sameAsBefore = async (page, when) => {
      const seen = await figures(page);
      assert.deepEqual({ orders:paidOf(seen.orders), deleted:paidOf(seen.deleted), total:cents(seen.total), paid:cents(seen.paid), due:cents(seen.due) }, expected, when);
      assert.equal(cents(seen.receipts), expected.paid, `${when}：各笔到账加起来也是已收`);
      // 订单表是全部订单；客户表的已收、待收含报价单，不含草稿。
      assert.deepEqual(seen.exported.map(cents), [paidSum(fixture.orders), paidSum(formal), formal.reduce((sum, o) => sum + cents(o.amount) - cents(o.paidAmount), 0)], `${when}：导出的表`);
    };
    const flush = async page => { await page.evaluate(() => { window.flushPendingSave(); }); await page.waitForFunction(() => !window.pendingSaveStatus().pending); };
    const record = async (page, id, value, date) => {
      await page.evaluate(id => openOrderDetail(id, { tab:'payment' }), id);
      await page.locator('#detailPayAmount').fill(String(value));
      await page.locator('#detailPayDate').fill(date);
      await page.locator('#detailPayDate').press('Tab');
      await h.click(page, '#orderDetailBody [data-pay-add]', '记下');
    };

    // ---- 1. 升级前的数据目录 ----
    const backup = (await api('/api/manual-backup', {})).data;
    const backupName = backup.name || backup.backup?.name || path.basename(backup.path || backup.file || '');
    assert.ok(backupName, JSON.stringify(backup));
    const revision = (await read()).revision;
    let A = await openPage();
    await sameAsBefore(A, '升级前的数据');
    await flush(A);
    assert.equal((await read()).revision, revision, '打开软件自己不存');
    // 改一张单的备注、存进去，再打开：还是一分不差，补的那笔编号和日期没变。
    await A.evaluate(() => { const target = state.orders.find(o => o.id === 'a1'); target.note = '改了备注'; target.updated = nowText(); saveState(); });
    await flush(A);
    await A.reload();
    await A.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    await sameAsBefore(A, '存过一次再打开');
    assert.deepEqual((await dbOrder('a1')).payments, [{ id:'pay-before', legacy:true, amount:300, date:'2020-03-02', channel:'PayPal', note:'' }]);

    // ---- 2. 两个窗口给同一张单各记一笔 ----
    let B = await openPage();
    await record(A, 'a1', 200.25, '2020-04-01');
    await h.waitToast(A, '已记下');
    await flush(A);
    await record(B, 'a1', 100.5, '2020-04-10');
    await h.waitToast(B, '已合并另一个窗口的修改');
    await flush(B);
    let saved = await dbOrder('a1');
    assert.deepEqual([saved.paidAmount, saved.payments.map(p => [p.date, p.amount])], [600.75, [['2020-03-02', 300], ['2020-04-01', 200.25], ['2020-04-10', 100.5]]], '一笔都没丢');
    assert.equal(await B.evaluate(() => document.getElementById('confirmModal').classList.contains('open')), false, '不用问');
    // 一边记一笔、另一边删一笔（A 还没看到 B 刚记的）：各算各的。
    const keepId = saved.payments[1].id;
    await A.evaluate(() => openOrderDetail('a1', { tab:'payment' }));
    await h.click(A, A.locator('#orderDetailBody [data-pay-remove]').first(), '删掉以前的已收');
    await h.waitToast(A, '已合并另一个窗口的修改');
    await flush(A);
    saved = await dbOrder('a1');
    assert.deepEqual([saved.paidAmount, saved.payments.map(p => p.amount), saved.payments[0].id], [300.75, [200.25, 100.5], keepId]);
    // 两边都把剩下的 500 记上了（多半是同一笔钱）：合起来会超过订单金额，来问。
    await A.reload(); await B.reload();
    for (const page of [A, B]) await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    await record(A, 'b2', 500, '2020-04-01');
    await h.waitToast(A, '已记下');
    await flush(A);
    await record(B, 'b2', 500, '2020-04-02');
    assert.match(await confirmText(B), /订单 KB2 · 收款记录：那边「04-01 500」\/ 你的「04-02 500」/);
    assert.equal((await dbOrder('b2')).paidAmount, 500, '没有记成 1000');
    await A.close(); await B.close();
    // B 的抽屉开着，后台换进了 A 刚记的一笔：B 再记，不能照旧清单存、把 A 的那笔盖掉；先换成最新的，再点一次才存。
    await setOrder('a1', { payments:recorded, paidAmount:500.5 });
    A = await openPage(); B = await openPage();
    await B.evaluate(() => openOrderDetail('a1', { tab:'payment' }));
    await record(A, 'a1', 20, '2020-04-06');
    await h.waitToast(A, '已记下');
    await flush(A);
    await B.unroute('**/api/revision');
    // 窗口拿到焦点时可能已经自己换过一次。
    await B.evaluate(() => macCheckRemoteRevision({ force:true }));
    await B.waitForFunction(() => state.orders.find(o => o.id === 'a1').paidAmount === 520.5);
    await B.locator('#detailPayAmount').fill('30');
    await h.click(B, '#orderDetailBody [data-pay-add]', '记下');
    await B.locator('.detail-pay-foot [role="status"]', { hasText:'另一个窗口刚改过这张单的收款' }).waitFor();
    assert.equal(await B.locator('#toast .toast-item:not(.leaving)').count(), 0, '提示不盖住「记下」');
    if (process.env.SHOT) await B.screenshot({ path:process.env.SHOT });
    assert.deepEqual([await B.locator('.detail-pay-row').count(), await B.locator('#detailPayAmount').inputValue(), (await dbOrder('a1')).paidAmount], [3, '30', 520.5], '清单是最新的，打的金额还在，还没存');
    await h.click(B, '#orderDetailBody [data-pay-add]', '记下');
    await h.waitToast(B, '已记下');
    await flush(B);
    saved = await dbOrder('a1');
    assert.deepEqual([saved.paidAmount, saved.payments.map(p => p.amount).sort((a, b) => a - b)], [550.5, [20, 30, 200.5, 300]]);
    // 只改备注：不用再点一次，也不把收款改回去。
    await A.reload(); await A.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    await record(A, 'a1', 40, '2020-04-07');
    await h.waitToast(A, '已记下');
    await flush(A);
    await B.evaluate(() => macCheckRemoteRevision({ force:true }));
    await B.waitForFunction(() => state.orders.find(o => o.id === 'a1').paidAmount === 590.5);
    await B.evaluate(() => { const note = document.querySelector('#orderDetailBody [data-dedit="note"]'); note.value = '只改备注'; note.dispatchEvent(new Event('input', { bubbles:true })); return uiDetailSave().then(() => {}); });
    await flush(B);
    saved = await dbOrder('a1');
    assert.deepEqual([saved.note, saved.paidAmount, saved.payments.length], ['只改备注', 590.5, 5]);
    // 说不准是不是同一笔钱的不自己相加：来问，选哪边已收和各笔就都是哪边的。
    const asked = await B.evaluate(() => {
      const source = JSON.parse(JSON.stringify(state));
      const make = (id, values) => Object.assign(source.orders.find(o => o.id === id), values);
      make('b2', { stage:'quote', paidAmount:0, amount:1000, depositAmount:300, depositPercent:30 }); delete source.orders.find(o => o.id === 'b2').payments;
      make('a1', { paidAmount:300, payments:[{ id:'p1', amount:300, date:'2020-03-05', channel:'PayPal', note:'' }] });
      const side = (id, change) => { const copy = JSON.parse(JSON.stringify(source)); change(copy.orders.find(o => o.id === id)); return copy; };
      const total = value => order => setOrderPaid(order, value);
      const add = amount => order => setOrderPaid(order, 300 + amount, { payments:[...order.payments, { id:newPaymentId(), amount, date:'2020-04-01', channel:'TT', note:'' }] });
      const produce = order => { order.stage = 'production'; adjustPaymentForManualMove(order, 'quote', 'production'); };
      return Object.fromEntries(Object.entries({
        '两边都拖进生产中，各自动记了定金':['b2', produce, produce], '两边各记了一样的金额':['a1', add(200), add(200)],
        '两边都改了已收总数':['a1', total(500), total(700)], '同一笔两边改成不一样的数':['a1', total(200), total(100)],
        '一边清零、一边改总数':['a1', total(0), total(500)], '各记一笔不一样的':['a1', add(200), add(100)]
      }).map(([name, [id, mine, theirs]]) => {
        const [m, t] = [side(id, mine), side(id, theirs)];
        return [name, ['mine', 'theirs'].map(prefer => {
          const copy = value => JSON.parse(JSON.stringify(value));
          const { state:merged, conflicts } = mergeMacStates(copy(source), copy(m), copy(t), prefer);
          const order = merged.orders.find(o => o.id === id);
          return [conflicts.length > 0, order.paidAmount, orderPaymentsTotal(order.payments)];
        })];
      }));
    });
    assert.deepEqual(asked, {
      '两边都拖进生产中，各自动记了定金':[[true, 300, 300], [true, 300, 300]], '两边各记了一样的金额':[[true, 500, 500], [true, 500, 500]],
      '两边都改了已收总数':[[true, 500, 500], [true, 700, 700]], '同一笔两边改成不一样的数':[[true, 200, 200], [true, 100, 100]],
      '一边清零、一边改总数':[[true, 0, 0], [true, 500, 500]], '各记一笔不一样的':[[false, 600, 600], [false, 600, 600]]
    });
    await A.close(); await B.close();

    // ---- 3. 旧版本改过已收：旧版本不认收款记录，原样带着 ----
    for (const [paid, amounts] of [[500.5, [300, 200.5]], [800, [299.5, 300, 200.5]], [310, [300, 10]], [0, undefined]]) {
      await setOrder('a1', { payments:recorded, paidAmount:paid });
      A = await openPage();
      const seen = (await figures(A)).orders.find(o => o.id === 'a1');
      assert.deepEqual([seen.paidAmount, seen.payments?.map(p => p.amount)], [paid, amounts], `旧版本把已收改成 ${paid}`);
      await A.close();
    }

    // ---- 4. 合并导入升级前导出的文件 ----
    await setOrder('a1', { payments:recorded, paidAmount:500.5 });
    A = await openPage();
    const imported = await A.evaluate(raw => {
      const file = prepareImportedData(raw).data;
      const next = mergeImportedState(state, file).state;
      return { a1:next.orders.find(o => o.id === 'a1'), orders:next.orders.map(({ id, amount, paidAmount }) => ({ id, amount, paidAmount })), replaced:file.orders.map(({ id, amount, paidAmount }) => ({ id, amount, paidAmount })) };
    }, { app:'trade-order-system', data:{ ...fixture, orders:fixture.orders.map(o => o.id === 'a1' ? { ...o, paidAmount:500.5 } : o) } });
    const fileExpected = { ...expected.orders, a1:[100000, 50050] };
    assert.deepEqual(paidOf(imported.orders), fileExpected);
    assert.deepEqual(paidOf(imported.replaced), fileExpected, '替换全部也一样');
    assert.deepEqual(imported.a1.payments, recorded, '一笔一笔记过的留着');

    // ---- 5. 从升级前的备份恢复 ----
    const restored = await api('/api/restore-backup', { name:backupName });
    assert.equal(restored.status, 200, JSON.stringify(restored.data));
    await A.close();
    A = await openPage();
    await sameAsBefore(A, '从升级前的备份恢复');

    assert.deepEqual([errors, dialogs], [[], []]);
    console.log('Order payments upgrade UI test passed: old data folder, old backup and old export keep every figure; two windows lose no payment; an older version in between.');
  } finally {
    if (browser) await browser.close();
    const exited = new Promise(resolve => server.once('exit', resolve));
    server.kill('SIGTERM');
    await exited;
    fs.rmSync(dataDir, { recursive:true, force:true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
