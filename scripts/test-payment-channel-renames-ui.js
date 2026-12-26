#!/usr/bin/env node
// 收款方式改过名的两个：「信用卡」改叫「Stripe」，「Paypal」改写成「PayPal」。旧数据里存的旧名（订单、回收站、客户资料、
// 订单默认收款方式、设置里的收款方式列表、以前导出的文件）读进来都显示成新名，筛选、统计按新名算，下次保存写回去的也是新名；
// 订单一张不少、别的收款方式不受影响。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, base, day } = require('./helpers/board-page');

const orders = [
  { ...base, id:'card1', num:'S100', client:'Card Buyer', paymentChannel:'信用卡', stage:'production', amount:800, paidAmount:800, orderType:'全款订单', createdAt:day(2), updated:`${day(2)} 10:00` },
  { ...base, id:'card2', num:'S101', client:'Card Buyer', paymentChannel:'信用卡', stage:'balance', amount:500, paidAmount:200, orderType:'定金订单', createdAt:day(3), updated:`${day(3)} 10:00` },
  { ...base, id:'pp', num:'S102', client:'Paypal Buyer', paymentChannel:'Paypal', stage:'production', amount:300, paidAmount:300, orderType:'全款订单', createdAt:day(4), updated:`${day(4)} 10:00` },
  { ...base, id:'tt', num:'S103', client:'Wire Buyer', paymentChannel:'TT', stage:'production', amount:400, paidAmount:400, orderType:'全款订单', createdAt:day(5), updated:`${day(5)} 10:00` }
];
const data = {
  orders,
  trashOrders:[{ ...base, id:'old', num:'S099', client:'Card Buyer', paymentChannel:'信用卡', stage:'quote', amount:100, trashedAt:`${day(1)} 09:00` }],
  deletedOrders:[{ ...base, id:'gone', num:'S098', client:'Paypal Buyer', paymentChannel:'Paypal', stage:'quote', amount:100, deletedAt:`${day(1)} 09:00` }],
  customers:{
    'Card Buyer':{ id:'cust-card-0001', client:'Card Buyer', paymentMethod:'信用卡' },
    'Paypal Buyer':{ id:'cust-paypal-0002', client:'Paypal Buyer', paymentMethod:'Paypal' }
  },
  orderSettings:{ defaultPaymentChannel:'信用卡', productDefaultRevision:1 },
  paymentMethods:['T/T 银行转账', '信用卡', 'Stripe', 'Paypal', 'PayPal']
};

(async () => {
  const browser = await launchBrowser();
  try {
    const { page, store, errors, dialogs } = await openBoard(browser, data);
    const loaded = await page.evaluate(() => ({
      orders:state.orders.map(o => [o.id, o.paymentChannel]),
      trash:state.trashOrders.map(o => o.paymentChannel),
      deleted:state.deletedOrders.map(o => o.paymentChannel),
      customers:Object.values(state.customers).map(c => [c.client, c.paymentMethod]),
      defaultChannel:state.orderSettings.defaultPaymentChannel,
      paymentMethods:state.paymentMethods,
      options:paymentChannelDefs.map(item => item.value)
    }));
    assert.deepEqual(loaded.orders, [['card1', 'Stripe'], ['card2', 'Stripe'], ['pp', 'PayPal'], ['tt', 'TT']], '旧订单的信用卡读成 Stripe、Paypal 读成 PayPal，别的不动，一张不少');
    assert.deepEqual(loaded.trash, ['Stripe'], '回收站里的也一样');
    assert.deepEqual(loaded.deleted, ['PayPal'], '已删除的订单也一样');
    assert.deepEqual(loaded.customers, [['Card Buyer', 'Stripe'], ['Paypal Buyer', 'PayPal']], '客户资料里的付款方式');
    assert.equal(loaded.defaultChannel, 'Stripe', '订单默认收款方式选的是信用卡的，还是这一项（不退回 PayPal）');
    assert.deepEqual(loaded.paymentMethods, ['T/T 银行转账', 'Stripe', 'PayPal'], '设置里的收款方式列表：改名、去重、顺序不变');
    assert.deepEqual(loaded.options, ['阿里巴巴', 'PayPal', '西联', 'Zelle', 'Stripe', 'TT'], '下拉里是 Stripe 和 PayPal，没有旧名');

    // 看板卡片上的收款标签
    const cardText = await page.locator('#pipeline .board-card[data-id="card1"]').innerText();
    assert.match(cardText, /Stripe/);
    assert.doesNotMatch(await page.locator('#pipeline').innerText(), /信用卡/);

    // 订单页：按 Stripe 筛选只剩那两张；统计「按收款方式」里是 Stripe
    await page.evaluate(() => setPage('order-list'));
    await page.waitForFunction(() => document.querySelectorAll('#orderListPaymentFilter option').length > 1);
    const filterOptions = await page.locator('#orderListPaymentFilter option').evaluateAll(list => list.map(o => o.value));
    assert(filterOptions.includes('Stripe') && !filterOptions.includes('信用卡'), `筛选项：${filterOptions}`);
    await page.locator('#orderListPaymentFilter').evaluate(sel => { sel.value = 'Stripe'; sel.dispatchEvent(new Event('change', { bubbles:true })); });
    await page.waitForFunction(() => document.querySelectorAll('#orderTableBody tr[data-order-list-id]').length === 2);
    const shown = await page.locator('#orderTableBody tr[data-order-list-id]').evaluateAll(rows => rows.map(r => r.dataset.orderListId).sort());
    assert.deepEqual(shown, ['card1', 'card2'], '按 Stripe 筛选');
    assert.match(await page.locator('#orderTableBody').innerText(), /Stripe/);

    // 按 PayPal 筛选：旧订单也在里面
    await page.locator('#orderListPaymentFilter').evaluate(sel => { sel.value = 'PayPal'; sel.dispatchEvent(new Event('change', { bubbles:true })); });
    await page.waitForFunction(() => [...document.querySelectorAll('#orderTableBody tr[data-order-list-id]')].map(row => row.dataset.orderListId).join() === 'pp');

    // 以前导出的文件：里面的旧名导入时也认得；订单默认收款方式存的是 Paypal 的，还是 PayPal
    const imported = await page.evaluate(raw => {
      const { orders, deletedOrders, customers, paymentMethods, orderSettings } = prepareImportedData(raw).data;
      return { channels:[...orders, ...deletedOrders].map(o => [o.id, o.paymentChannel]), customer:customers['Paypal Buyer'].paymentMethod, paymentMethods, defaultChannel:orderSettings.defaultPaymentChannel };
    }, { ...data, orderSettings:{ defaultPaymentChannel:'Paypal', productDefaultRevision:1 } });
    assert.deepEqual(imported, {
      channels:[['card1', 'Stripe'], ['card2', 'Stripe'], ['pp', 'PayPal'], ['tt', 'TT'], ['gone', 'PayPal']],
      customer:'PayPal', paymentMethods:['T/T 银行转账', 'Stripe', 'PayPal'], defaultChannel:'PayPal'
    }, '导入旧文件');

    // 粘贴识别：聊天里怎么写都认成同一个
    assert.deepEqual(await page.evaluate(() => ['Paypal', 'PayPal', 'paypal', 'PAYPAL', 'pp'].map(text => normalizePaymentChannelValue(text))), Array(5).fill('PayPal'));

    // 新建订单弹窗：默认收款方式是 Stripe
    await page.click('#newOrderBtn');
    assert.equal(await page.locator('#orderForm [name="paymentChannel"]').inputValue(), 'Stripe');

    // 下一次随便改点别的保存：写回去的全是 Stripe（只读进来不保存，见 queueCurrentMacState）
    const before = store.saves;
    await page.evaluate(() => { state.orders.find(o => o.id === 'pp').note = 'made-up note'; saveState(); return window.flushPendingSave(); });
    await page.waitForFunction(() => !window.pendingSaveStatus().saving && !window.pendingSaveStatus().pending);
    assert(store.saves > before, '保存过');
    const saved = store.current.data;
    assert.equal(JSON.stringify(saved).includes('信用卡'), false, '保存的数据里不再有「信用卡」');
    assert.equal(/"(?:paymentChannel|paymentMethod)":"Paypal"/.test(JSON.stringify(saved)), false, '也不再有旧写法的「Paypal」');
    assert.deepEqual(saved.orders.map(o => [o.id, o.paymentChannel]), [['card1', 'Stripe'], ['card2', 'Stripe'], ['pp', 'PayPal'], ['tt', 'TT']]);
    assert.deepEqual(saved.trashOrders.map(o => o.paymentChannel), ['Stripe']);
    assert.equal(saved.customers['Card Buyer'].paymentMethod, 'Stripe');
    assert.equal(saved.orderSettings.defaultPaymentChannel, 'Stripe');
    assert.deepEqual(saved.paymentMethods, ['T/T 银行转账', 'Stripe', 'PayPal']);

    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
    console.log('renamed payment channels (信用卡 → Stripe, Paypal → PayPal): ok');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
