#!/usr/bin/env node
// 客户页「该回访了」：离上一次下单超过这位客户平时间隔的 1.2 倍才进；只下过一次的、还有没完成的单的、报价和草稿都不算；
// 填了复购周期的用填的数；同一天几单算一次。这一组里两列换成「多久没下单」「上次下单」。
const assert = require('node:assert/strict');
const { base } = require('./helpers/board-page');
const { myTasksPage } = require('./helpers/my-tasks-page');

(async () => {
  // 2026-12-23 周三。
  const lab = await myTasksPage({ now:new Date('2026-12-23T10:00:00+08:00').getTime() });
  const { page, errors } = lab;
  try {
    const orders = [];
    const customers = {};
    const add = (client, dates, { cycle = '', ...order } = {}) => {
      customers[client] = { id:`c-${client}`, name:client, repurchaseCycle:cycle };
      dates.forEach(date => orders.push({ ...base, id:`o${orders.length}`, num:`R${orders.length}`, client, customerId:`c-${client}`, amount:100, paidAmount:100, orderType:'全款订单', stage:'done', createdAt:date, orderMonth:date.slice(0, 7), updated:`${date} 09:00`, ...order }));
    };
    // 间隔 30、30、60 天，中位数 30；离 11-13 有 40 天，超过 36。
    add('Median Buyer', ['2026-07-16', '2026-08-15', '2026-09-14', '2026-11-13']);
    // 间隔 30 天，离 11-17 正好 36 天：没超过，不进。
    add('Edge Buyer', ['2026-10-18', '2026-11-17']);
    // 同一天两单算一次，只剩一个下单日。
    add('Same Day Buyer', ['2026-05-01', '2026-05-01']);
    add('Once Buyer', ['2026-05-02']);
    // 只下过一次，但档案里填了 20 天。
    add('Cycle Buyer', ['2026-11-23'], { cycle:'20' });
    // 早就该回来了，可是手上还有一单没完成。
    add('Busy Buyer', ['2026-01-05', '2026-02-05']);
    add('Busy Buyer', ['2026-03-05'], { stage:'production' });
    // 第二单只是草稿。
    add('Draft Buyer', ['2026-04-01']);
    add('Draft Buyer', ['2026-05-01'], { isDraft:true });
    await page.route('**/api/data', route => route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders, customers, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } }));
    await lab.open();
    await page.evaluate(() => setPage('customers'));

    const heads = () => page.locator('#customerList .customer-row.head').innerText().then(text => text.split(/\s*\n\s*/).filter(Boolean));
    const plainHeads = await heads();
    const group = page.locator('#customerGroups [data-customer-group="revisit"]');
    assert.equal(await group.locator('.customer-group-count').innerText(), '2');
    await group.click();
    const rows = await page.locator('#customerList .customer-row:not(.head)').evaluateAll(list => list.map(el => el.innerText.replace(/\s+/g, ' ')));
    assert.equal(rows.length, 2);
    const row = name => rows.find(text => text.includes(name)) || '';
    assert.match(row('Median Buyer'), /40 天没下单 平时约 30 天一单/);
    assert.match(row('Median Buyer'), /上次 11-13/);
    assert.match(row('Cycle Buyer'), /30 天没下单 复购周期 20 天/);
    const revisitHeads = await heads();
    assert.ok(revisitHeads.includes('多久没下单') && revisitHeads.includes('上次下单'), revisitHeads.join());

    // 离开这一组，表头换回来。
    await page.locator('#customerGroups [data-customer-group="all"]').click();
    assert.deepEqual(await heads(), plainHeads);

    // 又下了一单，就不在这一组了；一个也没有时写明白。
    await page.evaluate(() => {
      const extra = client => ({ ...state.orders.find(order => order.client === client), id:`new-${client}`, num:`NEW ${client}`, createdAt:'2026-12-22', updated:'2026-12-22 09:00' });
      state.orders.push(extra('Median Buyer'), extra('Cycle Buyer'));
      renderCustomers();
    });
    await group.click();
    assert.equal(await group.locator('.customer-group-count').count(), 0);
    assert.match(await page.locator('#customerList').innerText(), /现在没有该回访的客户/);

    assert.deepEqual(errors, []);
    console.log('Customers to revisit passed: own rhythm times 1.2, manual cycle, one day counts once, single orders, open orders and drafts left out; the group has its own two columns and its own empty text.');
  } finally { await lab.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
