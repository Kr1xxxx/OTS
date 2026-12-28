#!/usr/bin/env node
// 工作台的「要付的钱」：接下来 30 天的续费扣费、到期要续的费用、每月固定开支排在一起，顶上写笔数和人民币合计；
// 点一行打开对应的那一项；今天点过「已扣费」的不再列；没读出来写明是哪一边；多的收在「还有 N 笔」里；不进 state。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createCostStore } = require('../mac-app/cost-store');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { h } = require('./helpers/board-page');
const { myTasksPage } = require('./helpers/my-tasks-page');

(async () => {
  // 2026-12-23 周三 10:00：30 天是 12-23 到 01-21。
  const lab = await myTasksPage({ now:new Date('2026-12-23T10:00:00+08:00').getTime() });
  const { page, errors } = lab;
  try {
    const subs = createSubscriptionStore(new DatabaseSync(':memory:'));
    const sub = item => subs.save({ cycleUnit:'month', cycleCount:1, category:'软件', provider:'', color:'#2f6fde', ...item });
    sub({ name:'云服务器', amount:25, currency:'USD', startDate:'2026-01-25' });
    sub({ name:'网盘', amount:30, currency:'CNY', startDate:'2026-01-23' });
    sub({ name:'代理', amount:3, currency:'CNY', cycleUnit:'day', startDate:'2026-12-01' });
    // 01-22 是第 31 天，不在里面。
    sub({ name:'下个月下旬的', amount:99, currency:'CNY', startDate:'2026-01-22' });
    const costs = createCostStore(new DatabaseSync(':memory:'));
    const cost = (book, item) => costs.save({ book, item });
    cost('platform', { kind:'top', name:'human hair', amount:36000, startsOn:'2026-01-20', endsOn:'2027-01-19' });
    cost('platform', { kind:'base', name:'年费', amount:29800, startsOn:'2026-01-23', endsOn:'2027-01-22' });
    cost('company', { kind:'salary', per:'month', name:'业务', amount:16000, startsOn:'2026-01-01', endsOn:'2026-12-31' });
    cost('company', { kind:'rent', per:'month', name:'办公室', amount:2000, startsOn:'2026-01-01', endsOn:'2026-12-31' });
    const down = { costs:true };
    await page.route('**/api/costs', route => down.costs ? route.fulfill({ status:500, json:{ ok:false, message:'磁盘忙' } }) : route.fulfill({ json:costs.list() }));
    await page.route('**/api/subscriptions', route => route.fulfill({ json:{ ...subs.list(), usdCnyRate:7 } }));
    await lab.open();

    const meta = () => page.locator('#dashPayoutMeta').innerText();
    const rows = () => page.locator('#dashPayoutList .feed-item').evaluateAll(list => list.map(el => [el.querySelector('b').textContent, el.querySelector('.feed-when').textContent, el.querySelector('.feed-desc').textContent]));

    // 费用没读出来：续费照列，写明缺哪一边，不写合计。
    await page.evaluate(() => setPage('dashboard'));
    await h.endsOn(meta, '接下来 30 天 · 3 笔 · 费用没读出来');
    // 再进来时重试，读出来了就补上。
    // 失败的那次可能读了两遍；第二遍还没回来时进页面不会重试，字就一直留着。
    await page.waitForFunction(() => !costState.loading);
    down.costs = false;
    await page.evaluate(() => { setPage('my-tasks'); setPage('dashboard'); });
    // 25 美元 × 7 = 175；代理 3 × 30 天 = 90；合计 30 + 90 + 175 + 18000 + 36000。
    await h.endsOn(meta, '接下来 30 天 · 5 笔 · ¥54,295');
    assert.deepEqual(await rows(), [
      ['代理', '¥90', '续费 · 12-23 起 30 次'],
      ['网盘', '¥30', '续费 · 12-23 周三 · 今天'],
      ['云服务器', '¥175', '续费 · 12-25 周五 · 2 天后 · $25'],
      ['每月固定开支', '¥18,000', '公司成本 · 这个月 · 工资社保、房租物业'],
      ['顶级展位 · human hair', '¥36,000', '平台费用 · 01-19 到期，要续的话']
    ]);
    assert.equal(await page.evaluate(() => /云服务器|human hair/.test(JSON.stringify(state))), false, 'the block never enters state');

    // 今天点过「已扣费」：这一行不用再付了。
    await page.evaluate(() => { const item = subscriptionState.items.find(entry => entry.name === '网盘'); item.extra = { ...item.extra, confirmedCharge:subscriptionLocalDate() }; renderDashPayouts(); });
    await h.endsOn(meta, '接下来 30 天 · 4 笔 · ¥54,265');

    // 点一行打开那一项。
    const row = name => page.locator('#dashPayoutList .feed-item', { hasText:name });
    await row('云服务器').click();
    await page.locator('#subscriptionDrawer.open').waitFor();
    assert.match(await page.locator('#subscriptionDrawer').innerText(), /云服务器/);
    await page.waitForFunction(() => document.getElementById('subscriptionDrawer').contains(document.activeElement));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('subscriptionDrawer').classList.contains('open'));
    await page.evaluate(() => setPage('dashboard'));
    await row('每月固定开支').click();
    assert.equal(await page.evaluate(() => document.querySelector('.page.active').id), 'page-company');
    await page.evaluate(() => setPage('dashboard'));
    await row('human hair').click();
    await page.waitForFunction(() => document.querySelector('.page.active').id === 'page-platform');

    // 超过 6 笔：多的收起来，点开、再收起。
    for (let i = 0; i < 4; i += 1) sub({ name:`工具 ${i}`, amount:10, currency:'CNY', startDate:'2026-01-28' });
    await page.evaluate(() => reloadSubscriptionsQuietly({ force:true }));
    await page.evaluate(() => setPage('dashboard'));
    const more = page.locator('[data-payout-more]');
    await h.endsOn(async () => (await rows()).length, 6);
    const hiddenCount = Number(/还有 (\d+) 笔/.exec(await more.innerText())[1]);
    await more.click();
    assert.equal((await rows()).length, 6 + hiddenCount);
    assert.equal(await more.innerText(), '收起');
    await more.click();
    assert.equal((await rows()).length, 6);

    // 都没有的时候一句话。
    await page.evaluate(() => { subscriptionState.items = []; costState.items = []; renderDashPayouts(); });
    assert.equal(await meta(), '接下来 30 天');
    assert.equal(await page.locator('#dashPayoutList').innerText(), '接下来 30 天没有要付的钱。');

    assert.deepEqual(errors, []);
    console.log('Dashboard payouts passed: renewals, costs due and fixed costs in one list with the total; daily charges merged; confirmed and later ones left out; rows open their item; a failed read is named and retried; long lists fold.');
  } finally { await lab.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
