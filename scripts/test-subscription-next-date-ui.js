#!/usr/bin/env node
// 新增续费时填「下次扣费日」：存下来的这一项，下一次扣费就是填的那一天，以后每期也还是那一天。
// - 29、30、31 号：前一个月没有这一天时，以前变成每月 28 / 30 号；
// - 离今天超过一个周期（试用期）：以前会提前一个周期就算扣过一次。
// - 填好这一天再加自定义周期：开始日期要跟着新周期重算。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { launchBrowser, h } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

const cases = [
  // [填的那天, 周期（月）, 开始日期, 接下来的三次扣费]
  ['2026-12-31', 1, '2026-11-30', ['2026-12-31', '2027-01-31', '2027-02-28']],
  ['2027-01-20', 1, '2026-12-20', ['2027-01-20', '2027-02-20', '2027-03-20']],
  ['2027-03-31', 1, '2027-03-31', ['2027-03-31', '2027-04-30', '2027-05-31']],
  ['2027-02-28', 1, '2027-02-28', ['2027-02-28', '2027-03-28', '2027-04-28']],
  ['2027-03-31', 12, '2026-03-31', ['2027-03-31', '2028-03-31', '2029-03-31']],
  ['2027-05-31', 6, '2026-11-30', ['2027-05-31', '2027-11-30', '2028-05-31']]
];

(async () => {
  const store = createSubscriptionStore(new DatabaseSync(':memory:'));
  const errors = [];
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ viewport:{ width:1440, height:920 }, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date('2026-12-25T10:00:00+08:00'));
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
      if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
      if (pathname === '/api/save') return route.fulfill({ json:{ ok:true, revision:2 } });
      if (pathname === '/api/subscriptions') return route.fulfill({ json:store.list() });
      if (pathname === '/api/subscriptions/options') return route.fulfill({ json:store.setOptions(JSON.parse(request.postData())) });
      if (pathname === '/api/subscriptions/save') {
        const { item, ...options } = JSON.parse(request.postData());
        try { return route.fulfill({ json:store.save(item, options) }); } catch (error) { return route.fulfill({ status:error.status || 500, json:{ ok:false, message:error.message } }); }
      }
      return route.fulfill({ json:{ ok:true } });
    });
    await page.goto('http://127.0.0.1:47999/trade-order-system.html#subscriptions');
    await page.waitForFunction(() => subscriptionState.loaded);
    await h.quiet(page);
    const form = page.locator('#subscriptionEditForm');
    for (const [next, months, start, charges] of cases) {
      const name = `${next} 每 ${months} 个月`;
      await page.evaluate(() => openSubscriptionEditor());
      await form.locator('[name="subName"]').fill(name);
      await form.locator('[name="subAmount"]').fill('10');
      await form.locator('[name="subNext"]').fill(next);
      // 先填日期再换周期：开始日期跟着重算。
      if (months !== 1) await h.click(page, `#subscriptionEditForm [data-opt-value="month:${months}"]`);
      assert.equal(await form.locator('[name="subStart"]').inputValue(), start, `${name}: start`);
      assert.match(await page.locator('#subscriptionPreviewWhen').innerText(), new RegExp(`^(?:2027-)?${charges[0].slice(5)}\\s`), `${name}: the preview counts down to the typed day`);
      await h.click(page, '#subscriptionSaveBtn');
      await page.waitForFunction(text => subscriptionState.items.some(item => item.name === text) && !document.getElementById('subscriptionEditModal').classList.contains('open'), name);
      const dates = await page.evaluate(text => {
        const item = subscriptionState.items.find(entry => entry.name === text);
        return subscriptionCharges(item, '2026-12-26', '2030-01-01', subscriptionRates()).slice(0, 3).map(charge => charge.date);
      }, name);
      assert.deepEqual(dates, charges, `${name}: charges`);
      assert.equal(store.list().items.find(item => item.name === name).startDate, start, `${name}: stored`);
    }
    // 填过「下次扣费日」又自己改开始日期：以改的那天为准，不留着前面那个号。
    await page.evaluate(() => openSubscriptionEditor());
    await form.locator('[name="subName"]').fill('自己改');
    await form.locator('[name="subAmount"]').fill('10');
    await form.locator('[name="subNext"]').fill('2026-12-31');
    await form.locator('[name="subStart"]').fill('2026-09-30');
    assert.equal(await form.locator('[name="subNext"]').inputValue(), '');
    assert.match(await page.locator('#subscriptionPreviewWhen').innerText(), /^12-30\s/);
    // 先填日期，再加一个自定义周期（45 天）：开始日期也跟着重算。以前停在往前一个月的那天，下次扣费变成 02-03。
    await form.locator('[name="subNext"]').fill('2027-01-20');
    assert.equal(await form.locator('[name="subStart"]').inputValue(), '2026-12-20');
    await h.click(page, '#subscriptionEditForm [data-sub-opts="cycle"] [data-opt-add]');
    const custom = form.locator('[data-sub-opt-add="cycle"]');
    await custom.locator('input').fill('45');
    await h.click(page, '#subscriptionEditForm [data-sub-opt-add="cycle"] [data-sub-unit] [data-value="day"]');
    await custom.locator('input').press('Enter');
    await page.waitForFunction(() => subscriptionDraft.cycleCount === 45);
    assert.equal(await form.locator('[name="subStart"]').inputValue(), '2026-12-06');
    assert.match(await page.locator('#subscriptionPreviewWhen').innerText(), /^2027-01-20\s/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
  console.log('Renewal next charge date test passed: the typed day is the next charge and stays the day of every later one, also for the 31st and for a trial longer than one cycle.');
})().catch(error => { console.error(error); process.exit(1); });
