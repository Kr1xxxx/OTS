#!/usr/bin/env node
// 顶栏的小眼睛「藏起金额」：每一页、订单抽屉、客户档案、铃铛里都看不到金额，重开还是这样；
// 藏着的时候照常干活，存下来的订单（金额、已收、记录里的字）和没藏的时候一模一样，不会把「••••」存进去。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, base, day, h } = require('./helpers/board-page');

// 每张单的金额都带 7 和 3：一眼认得出是不是漏了。
const order = (n, stage, amount, paid, more = {}) => ({ ...base, id:`o${n}`, num:`HA${n}`, client:`Amount Buyer ${n}`, amount, paidAmount:paid, orderType:'定金订单', stage, updated:`${day(1)} 09:00`, logs:[{ time:`${day(1)} 09:00`, text:`订单金额：- → ${amount}；已收：- → ${paid}` }, { time:`${day(1)} 08:00`, text:`收齐尾款：已收 $${paid} USD → $${amount} USD` }], ...more });
const orders = () => [
  order(1, 'quote', 7311, 0), order(2, 'production', 7322, 733), order(3, 'balance', 7333, 1733), order(4, 'shipment', 7344, 7344), order(5, 'done', 7355, 7355),
  order(6, 'quote', 7366, 737)
];
const data = () => ({ orders:orders(), monthlyTargets:{ [day(1).slice(0, 7)]:73737 } });

// 屏幕上（字、悬停提示、读屏的名字）像金额的都找出来：带币种符号的数、带币种字的数、3 位以上带逗号的数、图表的 7.3k。
const leaks = page => page.evaluate(() => {
  const amount = /(?:US\$|[$€£¥￥₺])\s?\d|\d[\d,.]*\s?(?:USD|CNY|元)|\d,\d{3}|\b\d+(?:\.\d)?k\b|\b73\d\d\b/;
  const found = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    // #targetInputHint 是目标怎么填的例子，不是他的钱。
    if (el.closest('script, style, symbol, textarea, option, #targetInputHint') || !el.checkVisibility()) continue;
    const texts = node === el ? ['title', 'aria-label', 'aria-valuetext', 'placeholder', 'data-chart-tip'].map(name => el.getAttribute(name)) : [node.nodeValue];
    texts.filter(text => text && amount.test(text)).forEach(text => found.push(`${el.id || el.getAttribute('class') || el.tagName}: ${text.trim().slice(0, 80)}`));
  }
  return found;
});
const pages = ['dashboard', 'order-list', 'customers', 'calendar', 'amount', 'analysis', 'profit', 'targets'];

// 干一遍活：收齐、进下一阶段、退回报价、撤销。返回存下来的订单，记录的时间去掉。
async function work(page, store) {
  await page.evaluate(() => { quickMarkPaidFull('o3'); moveOrderToStage('o1', 'production'); moveOrderToStage('o6', 'production'); });
  await page.evaluate(() => moveOrderToStage('o6', 'quote'));
  await page.evaluate(() => quickMarkPaidFull('o2'));
  await h.clickUndo(page, 'HA2');
  // 在抽屉里删掉一笔收款、再记一笔。
  await page.evaluate(() => openOrderDetail('o4', { tab:'payment' }));
  await h.click(page, '#orderDetailBody [data-pay-remove]', '删掉这笔收款');
  await page.waitForFunction(() => state.orders.find(item => item.id === 'o4').paidAmount === 0 && !document.getElementById('orderDetailBody').dataset.saving);
  await page.locator('#detailPayAmount').fill('7000');
  await page.locator('#detailPayAmount').press('Tab');
  await h.clearToasts(page);
  await h.click(page, '#orderDetailBody [data-pay-add]', '记下');
  await page.waitForFunction(() => state.orders.find(item => item.id === 'o4').paidAmount === 7000);
  await page.evaluate(() => window.flushPendingSave());
  return store.current.data.orders.map(({ updated, createdAt, shippedAt, logisticsUpdated, logs, payments = [], ...rest }) => ({ ...rest, payments:payments.map(({ id, ...payment }) => payment), logs:logs.map(log => log.text) }));
}

(async () => {
  const browser = await launchBrowser();
  try {
    const plain = await openBoard(browser, data());
    assert.ok((await leaks(plain.page)).length > 5, 'the scan does find amounts while they show');
    const want = await work(plain.page, plain.store);
    assert.ok(want.find(item => item.id === 'o3').logs[0].includes('$7,333 USD'), want.find(item => item.id === 'o3').logs[0]);
    await plain.context.close();

    const { page, context, store, errors, dialogs } = await openBoard(browser, data());
    const eye = page.locator('#amountsBtn');
    assert.equal(await eye.getAttribute('aria-label'), '藏起金额');
    await eye.click();
    assert.equal(await eye.getAttribute('aria-label'), '显示金额');
    for (const name of pages) {
      await page.evaluate(name => setPage(name), name);
      assert.deepEqual(await leaks(page), [], name);
    }
    // 目标那一格还是能改的框：不点进去时盖住，点进去看得见自己填的。
    const security = () => page.locator('#targetAmountInput').evaluate(el => getComputedStyle(el).webkitTextSecurity);
    assert.equal(await security(), 'disc');
    await page.locator('#targetAmountInput').focus();
    assert.equal(await security(), 'none');

    await page.evaluate(() => setPage('order-list'));
    for (const tab of ['info', 'payment', 'logistics', 'customer', 'records']) {
      await page.evaluate(tab => openOrderDetail('o3', { tab }), tab);
      await page.locator(`#orderDetailBody [data-detail-tab="${tab}"]`).waitFor();
      assert.deepEqual(await leaks(page), [], `order drawer, ${tab}`);
    }
    // 完整编辑的弹窗：填着的框照常显示，旁边的预览和记录盖住。
    await page.evaluate(() => { closeOrderDetail(); openOrder('o3'); });
    await page.locator('#orderModal.open').waitFor();
    assert.match(await page.locator('#orderModal').innerText(), /收齐尾款：已收 ••••/);
    assert.deepEqual(await leaks(page), [], 'order dialog');
    assert.equal(await page.locator('#orderForm [name="amount"]').inputValue(), '7333');
    await page.evaluate(() => closeOrder());
    await page.evaluate(() => { setPage('customers'); openCustomerModal('Amount Buyer 3', { viewOnly:true }); });
    assert.deepEqual(await leaks(page), [], 'customer profile');
    await page.evaluate(() => closeCustomerModal());
    await page.locator('#notifBtn').click();
    assert.deepEqual(await leaks(page), [], 'notifications');
    await page.keyboard.press('Escape');

    // 照常干活：存下来的和没藏时一样。
    await page.evaluate(() => setPage('dashboard'));
    assert.deepEqual(await work(page, store), want);
    assert.equal(JSON.stringify(store.current).includes('••'), false, 'no mask in what is saved');

    // 重开还是藏着；再点一下都回来。
    await page.reload();
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    await page.evaluate(() => setPage('dashboard'));
    assert.deepEqual(await leaks(page), [], 'after a reload');
    await page.locator('#amountsBtn').click();
    assert.ok((await leaks(page)).length > 5, 'the amounts are back');
    assert.equal(await page.evaluate(() => localStorage.getItem('ots-hide-amounts-v1')), null);

    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
    await context.close();
    console.log('Hide amounts passed: no amount on any page, in the drawer, the customer profile or the bell; kept over a reload; orders and their records are saved with the real numbers.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
