#!/usr/bin/env node
// 收款记录（订单的 payments）：
// - 抽屉「收款」页：「收到一笔」先填好剩下的待收，记下、改到账日、删掉都马上存，能撤销；已收永远等于各笔加起来；
// - 旧订单只有已收的总数：读进来补成一笔，编号和日期每次都一样，金额一分不动；旧版本改过已收的，以已收为准对齐；
// - 业务规则没动：已发货不算收齐、收齐之前有收款提醒之后没有、报价进生产中自动记定金 / 全款并能撤销；
// - 金额统计「按到账月份」：每笔算在自己的月份、用那个月的汇率；默认「按下单月份」的数不变；
// - 导出「收款记录」表，默认不勾。
// 数据都是编的，日期写死在过去。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, h } = require('./helpers/board-page');
const { freePortSync } = require('./helpers/free-port');
const { readXlsx } = require('./helpers/read-xlsx');

const order = (id, extra = {}) => ({
  id, num:`K${id.toUpperCase()}`, client:`Client ${id}`, amount:1000, paidAmount:0, orderType:'定金订单', depositAmount:300, depositPercent:30, stage:'production',
  currency:'USD', logisticsStatus:'未发货', createdAt:'2020-03-02', orderMonth:'2020-03', updated:'2020-05-06 09:00', logs:[], productType:'假发', paymentChannel:'PayPal',
  owner:'未分配', country:'🇺🇸 美国 United States', shipments:[], attachments:[], ...extra
});
const orders = [
  order('new'),
  order('old', { paidAmount:333.335 }),
  order('ship', { stage:'shipment', paidAmount:300, logisticsStatus:'运输中', shipments:[{ carrier:'DHL', trackingNumber:'1234567890', status:'运输中', shippedAt:'2020-04-01' }] }),
  order('quote', { stage:'quote' }),
  order('full', { stage:'quote', orderType:'全款订单', depositAmount:1000, depositPercent:100 }),
  // 3 月下单，3 月收定金、5 月收尾款；欧元在两个月的汇率不一样。
  order('eur', { currency:'EUR', stage:'done', paidAmount:1000, payments:[
    { id:'e1', amount:400, date:'2020-03-10', channel:'PayPal', note:'' }, { id:'e2', amount:600, date:'2020-05-10', channel:'TT', note:'水单在邮件里' }
  ] })
];
const ecbRates = [{ date:'2020-03-01', rates:{ USD:1.1 } }, { date:'2020-05-01', rates:{ USD:1.2 } }];

(async () => {
  const browser = await launchBrowser();
  try {
    const { page, store, errors, dialogs } = await openBoard(browser, { orders }, { port:freePortSync(), ecbRates });
    await page.waitForFunction(() => ecbHistoricalRates.length === 2);
    const today = await page.evaluate(() => datePickerToday());
    const cents = value => Math.round(value * 100);
    // 内存里和存下来的都查：收款记录加起来等于已收。
    const get = async id => {
      await h.flush(page);
      const memory = await h.order(page, id);
      const stored = store.current.data.orders.find(item => item.id === id);
      for (const item of [memory, stored]) assert.equal(cents((item.payments || []).reduce((sum, p) => sum + p.amount, 0)), cents(item.paidAmount), `${id}：已收等于各笔加起来`);
      assert.deepEqual(stored.payments, memory.payments);
      return memory;
    };
    const list = o => (o.payments || []).map(p => [p.date, p.channel, p.amount]);
    const card = page.locator('#orderDetailBody [data-pay-new]');
    const amount = page.locator('#detailPayAmount');
    const rows = () => page.locator('#orderDetailBody .detail-pay-row').evaluateAll(els => els.map(el => [el.querySelector('[data-pay-date]').value, el.querySelector('.detail-pay-what').firstChild.textContent, el.querySelector('strong').textContent]));
    const head = () => page.locator('#orderDetailBody .order-detail-payment-head strong').allTextContents();
    const open = async id => {
      await page.evaluate(id => openOrderDetail(id, { tab:'payment' }), id);
      await page.waitForFunction(id => detailOrderId === id && document.getElementById('orderDetailDrawer').classList.contains('open'), id);
    };
    const saved = () => page.waitForFunction(() => !document.getElementById('detailSaveBtn').dataset.morph && !document.getElementById('orderDetailBody').dataset.saving && !uiDetailUnsaved());
    // 日期框：打字、离开就提交。
    const setDate = async (locator, value) => {
      await locator.fill(value);
      await locator.press('Tab');
    };

    // ---- 1. 旧订单：补成一笔，金额一分不动；读两次结果一样；读进来不算改过 ----
    assert.equal(store.saves, 0, '打开软件自己不存');
    const old = await h.order(page, 'old');
    assert.equal(old.paidAmount, 333.34, '读进来取两位小数，和以前一样');
    assert.deepEqual(old.payments, [{ id:'pay-before', legacy:true, date:'2020-03-02', channel:'PayPal', amount:333.34, note:'' }]);
    const read = await page.evaluate(raw => {
      const once = JSON.parse(JSON.stringify(normalizeActiveOrder(raw)));
      const editedLater = normalizeActiveOrder({ ...raw, updated:'2021-01-01 09:00' });
      const oldVersion = paidAmount => normalizeActiveOrder({ ...raw, amount:1000, paidAmount, payments:[
        { id:'a', amount:300, date:'2020-03-05', channel:'PayPal', note:'', fee:12 }, { id:'b', amount:200, date:'2020-04-05', channel:'TT', note:'' }
      ] }).payments?.map(p => [p.id, p.date, p.amount, p.fee]);
      return {
        twice:JSON.stringify(normalizeActiveOrder(once)) === JSON.stringify(once),
        day:editedLater.payments[0].date,
        none:'payments' in normalizeActiveOrder({ ...raw, paidAmount:0 }),
        same:oldVersion(500), more:oldVersion(650), less:oldVersion(400), much:oldVersion(100), zero:oldVersion(0)
      };
    }, orders[1]);
    assert.deepEqual(read, {
      twice:true, day:'2020-03-02', none:false,
      same:[['a', '2020-03-05', 300, 12], ['b', '2020-04-05', 200, undefined]],
      more:[['pay-before', '2020-03-02', 150, undefined], ['a', '2020-03-05', 300, 12], ['b', '2020-04-05', 200, undefined]],
      less:[['a', '2020-03-05', 300, 12], ['b', '2020-04-05', 100, undefined]],
      much:[['a', '2020-03-05', 100, 12]],
      zero:undefined
    }, '旧版本改过已收：以已收为准，多的补一笔，少的从最近一笔往回减，不认识的字段留着');

    // ---- 2. 记下、撤销 ----
    await open('new');
    assert.equal(await amount.inputValue(), '1000', '先填好剩下的待收');
    assert.equal(await page.locator('#detailPayDate').inputValue(), today);
    assert.equal(await page.locator('#detailPayChannel').inputValue(), 'PayPal');
    await amount.fill('300');
    await setDate(page.locator('#detailPayDate'), '2020-03-05');
    await h.click(page, '#orderDetailBody [data-pay-add]', '记下');
    await saved();
    await h.waitToast(page, '已记下 $300');
    let now = await get('new');
    assert.deepEqual([now.paidAmount, list(now)], [300, [['2020-03-05', 'PayPal', 300]]]);
    assert.deepEqual(await rows(), [['2020-03-05', '定金', '$300 USD']]);
    assert.deepEqual(await head(), ['$1,000 USD', '$300 USD', '$700 USD']);
    assert.equal(await amount.inputValue(), '700', '下一笔先填好剩下的');
    await h.clickUndo(page, '已记下');
    await page.waitForFunction(() => !state.orders.find(o => o.id === 'new').paidAmount);
    now = await get('new');
    assert.deepEqual([now.paidAmount, now.payments, now.stage], [0, undefined, 'production']);
    assert.equal(await page.locator('#orderDetailBody [data-pay-list]').innerText(), '收款记录\n还没有收款。');

    // ---- 3. 三笔收齐：不按记的先后，按到账日排；收齐后卡片收起来 ----
    const record = async (value, date, channel) => {
      await h.clearToasts(page);
      if (value) await amount.fill(value);
      if (date) await setDate(page.locator('#detailPayDate'), date);
      if (channel) await page.evaluate(value => { const el = document.getElementById('detailPayChannel'); el.value = value; el.dispatchEvent(new Event('change', { bubbles:true })); }, channel);
      await h.click(page, '#orderDetailBody [data-pay-add]', '记下');
      await saved();
    };
    const channel = await page.locator('#detailPayChannel option').evaluateAll(els => els.map(el => el.value).find(value => value && value !== 'PayPal'));
    await record('200.1', '2020-04-05', channel);
    await record('300.2', '2020-03-05');
    await record('', '');
    now = await get('new');
    assert.deepEqual([now.paidAmount, list(now)], [1000, [['2020-03-05', 'PayPal', 300.2], ['2020-04-05', channel, 200.1], [today, 'PayPal', 499.7]]]);
    assert.deepEqual((await rows()).map(row => row[1]), ['定金', '第 2 笔', '尾款']);
    assert.equal(await card.isVisible(), false, '收齐了');
    assert.equal(now.logs.filter(entry => /已收/.test(entry.text)).length >= 3, true, '每笔都留了记录');

    // ---- 4. 改到账日、不许填以后的日子；删掉一笔 ----
    const dates = page.locator('#orderDetailBody [data-pay-date]');
    await setDate(dates.nth(1), '2020-02-01');
    await saved();
    await h.waitToast(page, '到账日改成 02-01');
    now = await get('new');
    assert.deepEqual([now.paidAmount, list(now).map(p => p[0])], [1000, ['2020-02-01', '2020-03-05', today]]);
    assert.match(now.logs.map(entry => entry.text).join('\n'), /收款记录：.*2020-04-05.*→.*2020-02-01/, '已收没变也留痕');
    // 以后的日子：日期框按最晚的那天（今天）填，提示写明改成了哪天，能撤销。
    const next = await page.evaluate(() => { const d = parseDate(datePickerToday()); d.setDate(d.getDate() + 2); return normalizeDate(d); });
    await h.clearToasts(page);
    await setDate(dates.nth(0), next);
    await saved();
    await h.waitToast(page, `到账日改成 ${today.slice(5)}`);
    assert.deepEqual(list(await get('new')).map(p => p[0]), ['2020-03-05', today, today]);
    await h.clickUndo(page, '到账日改成');
    await page.waitForFunction(() => state.orders.find(o => o.id === 'new').payments[0].date === '2020-02-01');
    await h.clearToasts(page);
    await h.click(page, page.locator('#orderDetailBody [data-pay-remove]').nth(1), '删掉 300.2');
    await saved();
    await h.waitToast(page, '已删除 03-05 收的 $300.2');
    now = await get('new');
    assert.deepEqual([now.paidAmount, now.payments.length], [699.8, 2]);
    assert.equal(await amount.inputValue(), '300.2');
    await h.clickUndo(page, '已删除');
    await page.waitForFunction(() => state.orders.find(o => o.id === 'new').paidAmount === 1000);
    assert.equal((await get('new')).payments.length, 3, '删掉的那笔撤销后回来');

    // ---- 5. 填错不记；打了金额直接点「保存」也记上 ----
    await open('ship');
    assert.equal(await amount.inputValue(), '700', '已发货不算收齐，还能记（2026-11-18）');
    for (const [value, text] of [['0', '收到的金额要大于 0'], ['', '请填收到的金额']]) {
      await h.clearToasts(page);
      await amount.fill(value);
      await h.click(page, '#orderDetailBody [data-pay-add]', '记下');
      await h.waitToast(page, text);
    }
    assert.equal((await get('ship')).paidAmount, 300);
    const reminded = () => page.evaluate(() => buildTaskItems().filter(task => task.type === 'payment').map(task => task.orderId));
    assert.ok((await reminded()).includes('ship'), '还欠款：有收款提醒');
    await amount.fill('650');
    assert.equal(await page.evaluate(() => uiDetailUnsaved()), true, '打了没记下算没保存');
    await h.click(page, '#detailSaveBtn', '保存');
    await saved();
    now = await get('ship');
    assert.deepEqual([now.paidAmount, now.stage, now.payments.map(p => p.amount)], [950, 'shipment', [300, 650]]);
    assert.ok((await reminded()).includes('ship'), '还差 50：提醒还在');
    await record('', '');
    now = await get('ship');
    assert.deepEqual([now.paidAmount, now.stage], [1000, 'shipment'], '收齐不动阶段');
    assert.equal((await reminded()).includes('ship'), false, '收齐：没有收款提醒');
    await page.evaluate(() => closeOrderDetail());

    // 藏起金额时：提示里盖住，存进记录里的是真实的数。
    await page.evaluate(() => { amountsHidden = true; document.documentElement.toggleAttribute('data-hide-amounts', true); openOrderDetail('ship', { tab:'payment' }); });
    await h.clearToasts(page);
    await h.click(page, page.locator('#orderDetailBody [data-pay-remove]').last(), '删掉最后一笔');
    await saved();
    assert.match((await h.toasts(page)).join(), /收的 •••• USD/);
    assert.doesNotMatch(await page.locator('#orderDetailBody [data-pay-list]').innerText(), /\$/);
    assert.equal(await amount.evaluate(el => getComputedStyle(el).webkitTextSecurity), 'disc', '先填好的金额也盖住，点进去改时才露出来');
    await h.clickUndo(page, '已删除');
    await page.waitForFunction(() => state.orders.find(o => o.id === 'ship').paidAmount === 1000);
    assert.match((await get('ship')).logs[0].text, /撤销：已删除 .* 收的 \$50 USD/);
    await page.evaluate(() => { amountsHidden = false; document.documentElement.toggleAttribute('data-hide-amounts', false); closeOrderDetail(); });

    // ---- 6. 报价 → 生产中自动记定金 / 全款；退回报价恢复 ----
    for (const [id, paid] of [['quote', 300], ['full', 1000]]) {
      await page.evaluate(id => moveOrderToStage(id, 'production'), id);
      now = await get(id);
      assert.deepEqual([now.stage, now.paidAmount, list(now)], ['production', paid, [[today, 'PayPal', paid]]]);
      await page.evaluate(id => moveOrderToStage(id, 'quote'), id);
      now = await get(id);
      assert.deepEqual([now.stage, now.paidAmount, now.payments], ['quote', 0, undefined]);
    }

    // ---- 7. 金额统计：两种看法 ----
    await page.evaluate(() => setPage('amount'));
    const reportFor = async (from, to) => page.evaluate(([from, to]) => {
      const range = document.getElementById('chartRange');
      range.value = 'custom';
      range.dispatchEvent(new Event('change', { bubbles:true }));
      const set = (id, value) => { const el = document.getElementById(id); if (![...el.options].some(o => o.value === value)) el.add(new Option(value, value)); el.value = value; el.dispatchEvent(new Event('change', { bubbles:true })); };
      set('chartFrom', from); set('chartTo', to);
      return Object.fromEntries(['reportUsd', 'reportPaid', 'reportDue'].map(id => [id, document.getElementById(id).textContent]));
    }, [from, to]);
    // 3 月下单的：old 333.34、new 1000、ship 1000、eur 1000 × 1.1（quote、full 是报价，不算）。
    const march = await reportFor('2020-03', '2020-03');
    assert.deepEqual(march, { reportUsd:'$4,100', reportPaid:'$3,433', reportDue:'$667' });
    assert.equal((await reportFor('2020-05', '2020-05')).reportPaid, '$0');
    await h.click(page, '#amountPaidView [data-amount-paid-view="receipt"]', '按到账月份');
    // 5 月到账：只有 eur 的 600 × 5 月的 1.2。
    assert.equal((await reportFor('2020-05', '2020-05')).reportPaid, '$720');
    // 3 月到账：old 333.34、new 的 300.2、ship 升级前的 300、eur 400 × 1.1 = 1373.54。订单额和待收还是按下单月份。
    const received = await reportFor('2020-03', '2020-03');
    assert.deepEqual(received, { ...march, reportPaid:'$1,374' });
    assert.match(await page.locator('#reportPaidSub').innerText(), /4 笔/);
    await h.click(page, '#amountPaidView [data-amount-paid-view="order"]', '按下单月份');
    assert.deepEqual(await reportFor('2020-03', '2020-03'), march, '换回来一样');

    // ---- 8. 导出 ----
    await page.evaluate(() => {
      window.download = async (name, content) => { window.__export = { name, base64:base64FromBytes(content) }; return true; };
      openExportModal();
    });
    await page.waitForFunction(() => document.getElementById('exportModal').classList.contains('open'));
    const pick = page.locator('#exportSheets [data-export-sheet="payments"] [data-export-pick]');
    assert.equal(await pick.isChecked(), false, '默认不勾');
    await h.click(page, '#exportSheets [data-export-sheet="payments"] .export-sheet-head .pick-check', '收款记录');
    await h.click(page, '#exportGoBtn', '导出表格');
    const file = await (await page.waitForFunction(() => window.__export)).jsonValue();
    assert.match(file.name, /^客户、订单和收款记录-/);
    const [header, ...body] = readXlsx(file.base64)['收款记录'];
    const line = Object.fromEntries(header.map((label, index) => [label, body.find(row => row.includes('水单在邮件里'))[index]]));
    assert.deepEqual([line['到账日'], line['订单号'], line['哪一笔'], line['金额'], line['币种'], line['金额 USD'], line['收款方式']], ['2020-05-10', 'KEUR', '尾款', 600, 'EUR', 720, 'TT']);
    assert.equal(body.length, 1 + 3 + 3 + 2, '每笔一行');

    assert.deepEqual([errors, dialogs], [[], []]);
    console.log('Order payments UI test passed: legacy fill, record / date / delete / undo, unchanged payment rules, receipts by month, export sheet.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
