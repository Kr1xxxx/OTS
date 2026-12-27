#!/usr/bin/env node
// 顶栏搜索里换算金额：整句是「数字 + 币种」才换，外币折人民币、人民币折美元，用这个月的汇率；回车复制算出来的数。
// 单号、只有数字、两个币种对不上的都不换；手上没有汇率的币种不出。
const assert = require('node:assert/strict');
const { h } = require('./helpers/board-page');
const { myTasksPage } = require('./helpers/my-tasks-page');
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

(async () => {
  const lab = await myTasksPage({ now:new Date('2026-12-23T10:00:00+08:00').getTime() });
  const { page, errors } = lab;
  try {
    await page.addInitScript(() => {
      window.__copied = [];
      Object.defineProperty(navigator, 'clipboard', { value:{ writeText:async text => { window.__copied.push(text); } } });
    });
    await lab.open();
    await page.evaluate(() => { state.exchangeSettings = { ...getExchangeSettings(), monthlyRates:{ '2026-12':6.8 } }; });

    const parsed = query => page.evaluate(query => { const typed = parseCurrencyAmount(query); return typed && [typed.amount, typed.currency]; }, query);
    for (const [query, want] of [
      ['1280 usd', [1280, 'USD']], ['$1,280.50', [1280.5, 'USD']], ['100刀', [100, 'USD']], ['US$ 99', [99, 'USD']],
      ['¥9000', [9000, 'CNY']], ['￥9000', [9000, 'CNY']], ['1.2 万元', [12000, 'CNY']], ['500块', [500, 'CNY']], ['１２８０ 美元', [1280, 'USD']],
      ['200 eur', [200, 'EUR']], ['30 英镑', [30, 'GBP']], ['A$50', [50, 'AUD']], ['80 加元', [80, 'CAD']], ['300 里拉', [300, 'TRY']],
      ['1280', null], ['K10100', null], ['$1280 rmb', null], ['2026元旦', null], ['0 usd', null], ['12,80 usd', null], ['usd', null], ['', null]
    ]) assert.deepEqual(await parsed(query), want, query);

    const type = async text => {
      await page.keyboard.press(`${mod}+k`);
      await page.waitForFunction(() => document.activeElement?.id === 'searchInput');
      await page.locator('#searchInput').fill('');
      await page.keyboard.type(text);
      await page.waitForFunction(text => document.getElementById('globalSearchPanel').classList.contains('open') && globalSearchRenderedQuery === text, text);
    };
    const first = () => page.evaluate(() => { const item = currentGlobalSearchResults[0]; return item?.type === 'calc' ? [item.title, item.subtitle] : null; });

    // 1280 × 6.8 = 8704；9000 ÷ 6.8 = 1323.529…
    await type('1280 usd');
    assert.deepEqual(await first(), ['¥8,704', '$1,280 × 6.80 · 12 月的汇率']);
    await page.keyboard.press('Enter');
    await h.waitToast(page, '已复制 8704');
    assert.deepEqual(await page.evaluate(() => window.__copied), ['8704']);
    await type('¥9000');
    assert.deepEqual(await first(), ['$1,323.53', '¥9,000 ÷ 6.80 · 12 月的汇率']);
    // 欧元没有汇率：不出，不乱算。
    await type('200 eur');
    assert.equal(await first(), null);
    // 藏起金额时，刚打的数照样算给他看。
    await page.keyboard.press('Escape');
    await page.locator('#amountsBtn').click();
    await type('1280 usd');
    assert.equal((await first())[0], '¥8,704');

    assert.deepEqual(errors, []);
    console.log('Search conversion passed: number plus currency only, both directions at the month rate, Enter copies the plain number, no rate no result.');
  } finally { await lab.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
