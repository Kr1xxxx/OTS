#!/usr/bin/env node
// 软件开着过月底、过年：停在「本月」「今年」的页面自己跟到新的一个月 / 一年，特意翻到别处的留在原处。
// - 费用页：跨年以后还停在去年，新一年的格子要自己翻页才看得到；
// - 业绩目标：还选着上个月、还写着「本月」，照着填会把新月份的目标存进上个月；
// - 续费日历：开着过月底停在上个月。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createCostStore } = require('../mac-app/cost-store');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { launchBrowser } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

(async () => {
  const costs = createCostStore(new DatabaseSync(':memory:'));
  const subscriptions = createSubscriptionStore(new DatabaseSync(':memory:'));
  costs.save({ book:'platform', item:{ kind:'base', name:'年费', amount:12000, startsOn:'2025-06-01', endsOn:'2027-05-31' } });
  costs.save({ book:'company', item:{ kind:'rent', per:'total', name:'办公室', amount:24000, startsOn:'2025-07-01', endsOn:'2027-06-30' } });
  subscriptions.save({ name:'Netflix', amount:30, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-01-03', category:'影音', color:'#ef4444' });
  const errors = [];
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ viewport:{ width:1440, height:920 }, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    let saved = null;
    await page.route('**/*', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
      if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
      if (pathname === '/api/save') {
        saved = route.request().postDataJSON();
        return route.fulfill({ json:{ ok:true, revision:saved.baseRevision + 1 } });
      }
      if (pathname === '/api/costs') return route.fulfill({ json:costs.list() });
      if (pathname === '/api/subscriptions') return route.fulfill({ json:subscriptions.list() });
      return route.fulfill({ json:{ ok:true } });
    });
    const clock = text => page.clock.setFixedTime(new Date(`${text}+08:00`));
    // 换日期后和软件里每分钟那次检查一样看一眼。
    const passTo = async text => { await clock(text); await page.evaluate(() => { checkTaskDayRollover(); }); };
    const open = name => page.evaluate(name => setPage(name), name);
    const year = book => page.locator(`.cost-page[data-cost-book="${book}"] .cost-year-title`).innerText();
    const target = () => page.evaluate(() => {
      const select = document.getElementById('targetMonth');
      return [select.value, [...select.options].filter(option => option.text.includes('本月')).map(option => option.value)];
    });

    await clock('2026-12-31T23:58:00');
    await page.goto('http://127.0.0.1:47999/trade-order-system.html#dashboard');
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    await open('company');
    await page.waitForFunction(() => costState.loaded && !costState.loading);
    await page.locator('.cost-page[data-cost-book="company"] [data-cost-year="-1"]').click();
    assert.equal(await year('company'), '2025年');
    await open('targets');
    assert.deepEqual(await target(), ['2026-12', ['2026-12']]);
    await open('subs-calendar');
    await page.waitForFunction(() => subscriptionState.loaded);
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2026年12月');
    await open('platform');
    assert.equal(await year('platform'), '2026年');

    // 开着平台费用过年：换到 2027 年；公司成本是特意翻到 2025 年的，留着。
    await passTo('2027-01-01T00:01:00');
    assert.equal(await year('platform'), '2027年');
    await open('company');
    assert.equal(await year('company'), '2025年');
    await open('targets');
    assert.deepEqual(await target(), ['2027-01', ['2027-01']]);

    // 同一年里过月底，续费日历开着：换到二月，选中的是今天。
    await open('subs-calendar');
    await passTo('2027-02-01T00:01:00');
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2027年2月');
    assert.equal(await page.evaluate(() => subscriptionCalPick), '2027-02-01');
    await open('platform');
    assert.equal(await year('platform'), '2027年');

    // 业绩目标跟到二月，存的目标也是二月的。
    await open('targets');
    assert.deepEqual(await target(), ['2027-02', ['2027-02']]);
    await page.locator('#targetAmountInput').fill('5万');
    await page.locator('#targetAmountInput').press('Enter');
    await page.evaluate(() => window.flushPendingSave());
    assert.deepEqual((saved.state.data || saved.state).performanceTargets, { '2027-02':50000 });

    // 目标打了一半没存就过了月底：留在那个月，打的字还在；特意选的别的月份也留着。
    await page.locator('#targetAmountInput').fill('6万');
    await passTo('2027-03-01T00:01:00');
    assert.deepEqual(await target(), ['2027-02', ['2027-03']]);
    assert.equal(await page.locator('#targetAmountInput').inputValue(), '6万');
    await page.evaluate(() => { targetDraft = null; return changeTargetMonth('2026-11'); });
    await passTo('2027-04-01T00:01:00');
    assert.deepEqual(await target(), ['2026-11', ['2027-04']]);
    // 续费日历翻到别的月份看着，也不动。
    await open('subs-calendar');
    await page.locator('#page-subs-calendar [data-subs-cal-shift="-1"]').click();
    await passTo('2027-05-01T00:01:00');
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2027年3月');

    assert.deepEqual(errors, []);
    console.log('Month rollover UI test passed: cost pages, the target month and the renewal calendar follow a new month or year, and stay where the user turned to on purpose.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
