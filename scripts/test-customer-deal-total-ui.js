// 客户页的「成交额」只算生产中起的单（isRevenueOrder），和订单额、客户等级同一个数；报价单不算进去。
// 待收照旧含报价单（和工作台「待收款」一致）；「已收齐客户 / 待收款客户」分组按待收分，和列表那一格一样。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, base, day } = require('./helpers/board-page');

(async () => {
  const browser = await launchBrowser();
  try {
    const order = (id, client, stage, amount, paidAmount) => ({ ...base, id, num:`K-${id}`, client, stage, amount, paidAmount, orderType:'定金订单', updated:`${day(2)} 09:00` });
    const orders = [
      order('a1', 'Alpha Wigs', 'production', 1000, 300),
      order('a2', 'Alpha Wigs', 'quote', 500, 0),
      order('b1', 'Beta Lashes', 'quote', 400, 0),
      order('c1', 'Gamma Hair', 'done', 800, 800),
      order('c2', 'Gamma Hair', 'quote', 200, 0),
      order('d1', 'Delta Beauty', 'shipment', 600, 600),
      { ...order('e1', 'Delta Beauty', 'production', 900, 0), isDraft:true }
    ];
    const { page, errors } = await openBoard(browser, { orders }, { port:47972 });
    const records = await page.evaluate(() => Object.fromEntries(clientHistory().map(customerWorkspaceRecord)
      .map(r => [r.client, { total:Math.round(r.total), paid:Math.round(r.paid), due:Math.round(r.due), orderCount:r.orderCount }])));
    // 同一批订单：客户的成交额 = 这位客户在订单额里的合计（isRevenueOrder 的单）。
    const revenue = await page.evaluate(() => {
      const byClient = {};
      state.orders.filter(o => isRevenueOrder(o) && orderAmountValue(o) > 0).forEach(o => { byClient[o.client] = (byClient[o.client] || 0) + usdTotal([o]); });
      return Object.fromEntries(Object.entries(byClient).map(([k, v]) => [k, Math.round(v)]));
    });
    for (const [client, value] of Object.entries(revenue)) assert.equal(records[client].total, value, `${client}: 成交额 = 订单额里的合计`);
    assert.deepEqual(records['Alpha Wigs'], { total:1000, paid:300, due:1200, orderCount:2 }, '报价单不算成交额，待收照旧含它');
    assert.deepEqual(records['Beta Lashes'], { total:0, paid:0, due:400, orderCount:1 }, '只有报价单：成交额 0，待收照旧');
    assert.deepEqual(records['Gamma Hair'], { total:800, paid:800, due:200, orderCount:2 });
    assert.deepEqual(records['Delta Beauty'], { total:600, paid:600, due:0, orderCount:1 }, '草稿不算');

    await page.evaluate(() => setPage('customers'));
    await page.waitForSelector('#customerGroups [data-customer-group="paid"]');
    const group = async id => {
      await page.locator(`#customerGroups [data-customer-group="${id}"]`).click();
      return page.evaluate(() => [...document.querySelectorAll('#customerList [data-view-customer]')]
        .map(el => el.dataset.viewCustomer).filter((v, i, a) => a.indexOf(v) === i).sort());
    };
    assert.deepEqual(await group('paid'), ['Delta Beauty'], '已收齐：有成交、没有待收');
    assert.deepEqual(await group('unpaid'), ['Alpha Wigs', 'Beta Lashes', 'Gamma Hair'], '待收款：待收 > 0，含只有报价单的客户');
    const summary = await page.locator('#customerWorkspaceSummary').innerText();
    assert.match(summary, /成交额 USD/);
    assert.doesNotMatch(summary, /成交 USD/);

    assert.deepEqual(errors, []);
    console.log('Customer deal total passed: 成交额 leaves out quotes like 订单额 and the level, 待收 still counts them, the paid / unpaid groups follow 待收.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
