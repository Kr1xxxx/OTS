#!/usr/bin/env node
// 续费页的土耳其里拉（土耳其区 App Store）：列表、票据、详情、本月卡底下的说明按 ₺ 写原价、按里拉汇率折人民币；
// 里拉汇率从 /api/try-cny-rate 取（有里拉的项才取），没取到时按估的数算并写明；新加一项选「App Store 土耳其区」
// 币种跟着换成 TRY，金额符号是 ₺；里拉余额按里拉记。美元照旧按续费页自己的汇率。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { h } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

const now = new Date('2026-03-18T10:00:00+08:00');

async function openPage(browser, store, tryAnswer) {
  const context = await browser.newContext({ viewport:{ width:1440, height:920 }, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
  const page = await context.newPage();
  await page.clock.setFixedTime(now);
  const errors = [];
  const rateAsks = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
    if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
    if (pathname === '/api/save') return route.fulfill({ json:{ ok:true, revision:2 } });
    if (pathname === '/api/try-cny-rate') {
      rateAsks.push(pathname);
      return tryAnswer ? route.fulfill({ json:{ ok:true, ...tryAnswer } }) : route.fulfill({ status:500, json:{ ok:false, message:'offline' } });
    }
    if (pathname.startsWith('/api/subscriptions')) {
      const body = request.postData() ? JSON.parse(request.postData()) : {};
      const result = pathname === '/api/subscriptions' ? store.list()
        : pathname === '/api/subscriptions/save' ? store.save(body.item)
        : pathname === '/api/subscriptions/wallet' ? store.setWallet(body)
        : pathname === '/api/subscriptions/options' ? store.setOptions(body) : store.setRate(body);
      return route.fulfill({ json:result });
    }
    return route.fulfill({ json:{ ok:true } });
  });
  await page.goto('http://127.0.0.1:47999/trade-order-system.html#subscriptions');
  await page.locator('#subsList .subs-row').first().waitFor();
  return { page, errors, rateAsks, context };
}

(async () => {
  const browser = await chromium.launch({ headless:true });
  try {
    // ---- Only dollars and yuan: the lira rate is never asked for, and nothing about the lira is written ----
    const plain = createSubscriptionStore(new DatabaseSync(':memory:'));
    plain.save({ name:'ChatGPT Plus', amount:20, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:'2025-11-18', category:'AI', paymentMethod:'信用卡' });
    const first = await openPage(browser, plain, { rate:0.125, source:'boc', publishedAt:'2026-03-18 09:15' });
    await h.quiet(first.page);
    assert.deepEqual(first.rateAsks, [], 'no lira item: no lira rate asked');
    assert.doesNotMatch(await first.page.locator('#subsHeroYear').innerText(), /里拉/);

    // ---- New item: picking 「App Store 土耳其区」 switches the currency to TRY and asks for the rate ----
    await first.page.locator('#subsAddBtn').click();
    const form = first.page.locator('#subscriptionEditForm');
    await form.waitFor();
    await form.locator('[name="subName"]').fill('YouTube Premium');
    await form.locator('[name="subAmount"]').fill('104.99');
    await form.locator('[data-sub-opts="payment"] [data-opt-value="App Store 土耳其区"]').click();
    assert.equal(await form.locator('[data-sub-segment="currency"] [aria-pressed="true"]').innerText(), 'TRY');
    assert.equal(await first.page.locator('#subscriptionCurrencySymbol').innerText(), '₺');
    await first.page.waitForFunction(() => subscriptionState.tryRate?.rate === 0.125);
    assert.equal(first.rateAsks.length, 1);
    assert.equal(await first.page.locator('#subscriptionPreviewPrice').innerText(), '₺104.99');
    assert.match(await first.page.locator('#subscriptionAmountHint').innerText(), /≈¥13\.12（1 TRY = 0\.125 CNY）/);
    await first.page.locator('#subscriptionSaveBtn').click();
    await first.page.waitForFunction(() => subscriptionState.items.some(item => item.name === 'YouTube Premium'));
    const saved = plain.list().items.find(item => item.name === 'YouTube Premium');
    assert.deepEqual([saved.currency, saved.amount, saved.paymentMethod], ['TRY', 104.99, 'App Store 土耳其区']);
    assert.deepEqual(first.errors, []);
    await first.context.close();

    // ---- A lira item on file: row, ticket, detail and the month card's note ----
    const store = createSubscriptionStore(new DatabaseSync(':memory:'));
    store.save({ name:'Netflix', amount:30, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-01-03', category:'其他', paymentMethod:'支付宝' });
    store.save({ name:'YouTube Premium', amount:104.99, currency:'TRY', cycleUnit:'month', cycleCount:1, startDate:'2026-01-20', category:'其他', paymentMethod:'App Store 土耳其区' });
    store.setWallet({ method:'App Store 土耳其区', balance:250, currency:'TRY', asOf:'2026-03-18' });
    const second = await openPage(browser, store, { rate:0.125, source:'boc', publishedAt:'2026-03-18 09:15' });
    const { page } = second;
    await page.waitForFunction(() => /里拉按 0\.125/.test(document.getElementById('subsHeroYear')?.textContent || ''));
    await h.quiet(page);
    assert.match(await page.locator('#subsHeroYear').innerText(), /美元按 7\.1 折算 · 里拉按 0\.125 折算（中行 03-18）/);
    const row = page.locator('#subsList .subs-row', { hasText:'YouTube Premium' });
    assert.match(await row.innerText(), /₺104\.99/);
    assert.match(await row.innerText(), /≈¥13\.12/);
    // The ticket in front is the next charge (YouTube on the 20th): lira big, yuan small.
    const ticket = page.locator('.subs-tk.front');
    assert.match(await ticket.locator('.subs-tk-p').innerText(), /₺\s*104\.99/);
    assert.match(await ticket.innerText(), /≈¥13\.12/);
    // The lira balance: two charges of 104.99 fit in 250, the third does not.
    assert.match(await page.locator('.subs-method', { hasText:'App Store 土耳其区' }).innerText(), /₺250\.00/);
    await row.click();
    await page.locator('#subscriptionDrawer.open').waitFor();
    assert.match(await page.locator('#subscriptionDrawer').innerText(), /土耳其里拉 · 1 TRY = 0\.125 CNY/);
    assert.deepEqual(second.errors, []);
    await second.context.close();

    // ---- The rate cannot be had: the estimate is used and said ----
    const third = await openPage(browser, store, null);
    await third.page.waitForFunction(() => /里拉暂按/.test(document.getElementById('subsHeroYear')?.textContent || ''));
    assert.match(await third.page.locator('#subsHeroYear').innerText(), /里拉暂按 0\.12 估算（汇率还没取到）/);
    assert.match(await third.page.locator('#subsList .subs-row', { hasText:'YouTube Premium' }).innerText(), /≈¥12\.60/);
    assert.deepEqual(third.errors, []);
    await third.context.close();
  } finally {
    await browser.close();
  }
  console.log('Subscription lira UI test passed: TRY rows, ticket, detail and balance in ₺ with the lira rate, 「App Store 土耳其区」 picks TRY, rate asked only when needed, estimate when it fails.');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
