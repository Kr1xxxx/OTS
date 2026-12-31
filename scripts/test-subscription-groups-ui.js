#!/usr/bin/env node
// 续费列表分组：停用的（到期就停、已停用）单独在最下面，不和在用的混排；在用的按离扣费几天分成
// 已过期 / 7 天内 / 30 天内 / 30 天以后，标题写几项、共多少，7 天内 + 30 天内 = 顶部「未来 30 天」。
// 空的组不出标题；筛选和搜索时照样分；停止续费后那一行挪到「到期就停」，撤销后挪回来。
// 「按类型」：一个类型一组，同一家服务的挨在一起，标题写平均每月，停用的照样在最下面；选择刷新后还在。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { h } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

const now = new Date('2026-03-18T10:00:00+08:00');

async function openPage(browser, store) {
  const context = await browser.newContext({ viewport:{ width:1440, height:920 }, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
  const page = await context.newPage();
  await page.clock.setFixedTime(now);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
    if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
    if (pathname === '/api/save') return route.fulfill({ json:{ ok:true, revision:2 } });
    if (pathname.startsWith('/api/subscriptions')) {
      const body = request.postData() ? JSON.parse(request.postData()) : {};
      const result = pathname === '/api/subscriptions' ? store.list()
        : pathname === '/api/subscriptions/save' ? store.save(body.item)
        : pathname === '/api/subscriptions/delete' ? store.remove(body)
        : pathname === '/api/subscriptions/wallet' ? store.setWallet(body)
        : pathname === '/api/subscriptions/options' ? store.setOptions(body) : store.setRate(body);
      return route.fulfill({ json:result });
    }
    return route.fulfill({ json:{ ok:true } });
  });
  await page.goto('http://127.0.0.1:47999/trade-order-system.html#subscriptions');
  await page.locator('#subsList .subs-row').first().waitFor();
  return { page, errors, context };
}

// The list as the user reads it: every heading with the names under it.
const groupsOf = page => page.evaluate(() => {
  const groups = [];
  document.querySelectorAll('#subsList .subs-group, #subsList .subs-name').forEach(el => {
    if (el.matches('.subs-group')) groups.push([el.textContent.trim()]);
    else groups.at(-1).push(el.textContent);
  });
  return groups;
});

(async () => {
  const store = createSubscriptionStore(new DatabaseSync(':memory:'));
  const add = (name, amount, startDate, extra = {}) => store.save({ name, amount, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate, category:'AI', paymentMethod:'支付宝', ...extra });
  add('Beta Host', 40, '2025-12-20', { category:'VPS' });
  add('Alpha AI', 100, '2026-01-22');
  add('Gamma Mail', 25, '2026-02-10', { category:'邮箱' });
  add('Delta Cloud', 600, '2025-09-01', { cycleCount:12, category:'VPS' });
  add('Omega Domain', 88, '2025-03-15', { cycleCount:12, autoRenew:false, renewedThrough:'2025-03-15', category:'域名' });
  add('Ends Tomorrow', 30, '2026-01-19', { status:'cancelled', endsOn:'2026-03-19' });
  add('Old Tool', 12, '2025-10-05', { status:'cancelled', endsOn:'2026-01-05' });

  const browser = await chromium.launch({ headless:true });
  try {
    const { page, errors, context } = await openPage(browser, store);
    await h.quiet(page);
    assert.deepEqual(await groupsOf(page), [
      ['已过期，还没续1 项 · 共 ¥88.00', 'Omega Domain'],
      ['7 天内2 项 · 共 ¥140.00', 'Beta Host', 'Alpha AI'],
      ['30 天内1 项 · 共 ¥25.00', 'Gamma Mail'],
      ['30 天以后1 项 · 共 ¥600.00', 'Delta Cloud'],
      ['到期就停1 项', 'Ends Tomorrow'],
      ['已停用1 项', 'Old Tool']
    ]);

    // One card per group, one item per row; the stopped part is set off by a line, and what is over has no card fill.
    const look = await page.evaluate(() => {
      const list = document.getElementById('subsList').getBoundingClientRect();
      const fill = name => getComputedStyle([...document.querySelectorAll('#subsList .subs-rows')].find(card => card.textContent.includes(name))).backgroundColor;
      return {
        wide:[...document.querySelectorAll('#subsList .subs-row')].every(el => el.getBoundingClientRect().width > list.width - 4),
        lines:[...document.querySelectorAll('.subs-group')].map(el => parseFloat(getComputedStyle(el).borderTopWidth) > 0),
        same:fill('Old Tool') === fill('Ends Tomorrow')
      };
    });
    assert.deepEqual(look, { wide:true, lines:[false, false, false, false, true, false], same:false });

    // Type filter and search keep the groups and drop the empty ones.
    await page.locator('#subsFilter [data-sub-filter="VPS"]').click();
    assert.deepEqual((await groupsOf(page)).map(group => group.slice(1)), [['Beta Host'], ['Delta Cloud']]);
    await page.locator('#subsFilter [data-sub-filter="all"]').click();
    await page.locator('#subsSearch').fill('old');
    await page.waitForFunction(() => document.querySelectorAll('#subsList .subs-row').length === 1);
    assert.deepEqual(await groupsOf(page), [['已停用1 项', 'Old Tool']]);
    assert.equal(await page.locator('.subs-group').evaluate(el => getComputedStyle(el).borderTopWidth), '0px', 'nothing above: no line');
    await page.locator('#subsSearch').fill('');
    await page.waitForFunction(() => document.querySelectorAll('#subsList .subs-row').length === 7);

    // Stop one: it leaves the active groups at once; undo brings it back.
    await page.locator('#subsList .subs-row', { hasText:'Alpha AI' }).click();
    await page.locator('#subscriptionDrawer.open').waitFor();
    await page.locator('#subscriptionDrawer [data-sub-action="toggle"]').click();
    await page.getByRole('button', { name:/已关掉/ }).click();
    await page.waitForFunction(() => subscriptionState.items.find(item => item.name === 'Alpha AI').status === 'cancelled');
    const stopped = await groupsOf(page);
    assert.deepEqual(stopped.find(group => group[0].startsWith('到期就停')), ['到期就停2 项', 'Ends Tomorrow', 'Alpha AI']);
    assert.deepEqual(stopped.find(group => group[0].startsWith('7 天内')), ['7 天内1 项 · 共 ¥40.00', 'Beta Host']);
    await page.getByRole('button', { name:'撤销' }).click();
    await page.waitForFunction(() => subscriptionState.items.find(item => item.name === 'Alpha AI').status === 'active');
    assert.deepEqual((await groupsOf(page)).find(group => group[0].startsWith('7 天内')), ['7 天内2 项 · 共 ¥140.00', 'Beta Host', 'Alpha AI']);

    // By type: one group per type in the order of the filter buttons, the same service side by side (by name
    // alone 工作用 Claude would come first, with Alpha AI between it and Claude Pro), monthly cost in the heading, stopped ones still last.
    store.save({ name:'Claude Pro', amount:120, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-03-01', category:'AI', paymentMethod:'支付宝' });
    store.save({ name:'工作用 Claude', amount:30, currency:'CNY', cycleUnit:'month', cycleCount:3, startDate:'2026-03-15', category:'AI', paymentMethod:'支付宝' });
    await page.reload();
    await page.locator('#subsList .subs-row').first().waitFor();
    assert.equal(await page.locator('#subsGroupBy [aria-pressed="true"]').innerText(), '按时间', 'by time until the user picks');
    await page.locator('#subsGroupBy [data-sub-group-by="type"]').click();
    const byType = [
      ['AI3 项 · 每月约 ¥230.00', 'Alpha AI', 'Claude Pro', '工作用 Claude'],
      ['VPS2 项 · 每月约 ¥90.00', 'Beta Host', 'Delta Cloud'],
      ['域名1 项 · 每月约 ¥7.33', 'Omega Domain'],
      ['邮箱1 项 · 每月约 ¥25.00', 'Gamma Mail'],
      ['到期就停1 项', 'Ends Tomorrow'],
      ['已停用1 项', 'Old Tool']
    ];
    const typed = await groupsOf(page);
    const order = await page.locator('#subsFilter [data-sub-filter]').evaluateAll(list => list.map(button => button.dataset.subFilter).slice(1));
    assert.deepEqual(typed.slice(0, 4).map(group => group[0].replace(/\d+ 项.*/, '')), order, 'types in the order of the filter buttons');
    assert.deepEqual([...typed.slice(0, 4)].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN')), [...byType.slice(0, 4)].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN')));
    assert.deepEqual(typed.slice(4), byType.slice(4));
    assert.match(await page.locator('#subsHeroYear').innerText(), /每月约 ¥352\.33/, 'the groups add up to the month card');
    await page.reload();
    await page.locator('#subsList .subs-row').first().waitFor();
    assert.equal(await page.locator('#subsGroupBy [aria-pressed="true"]').innerText(), '按类型', 'the choice stays after a reload');
    assert.deepEqual(await groupsOf(page), typed);

    // Deleting the only row of a group: the keyboard goes on to the row below, in the next group.
    const below = await page.locator('#subsList .subs-row').evaluateAll(list => {
      const at = list.findIndex(row => row.textContent.includes('Omega Domain'));
      return (list[at + 1] || list[at - 1]).dataset.subId;
    });
    await page.locator('#subsList .subs-row', { hasText:'Omega Domain' }).click();
    await page.locator('#subscriptionDrawer.open').waitFor();
    // The drawer slides in for a moment. On a slow machine it stands still for two frames before it starts, hover() takes
    // that for settled, and the press lands beside the button (macOS CI, 2026-12-31): wait until it has arrived.
    await page.waitForFunction(() => { const drawer = document.getElementById('subscriptionDrawer'); return !document.getAnimations().some(a => a.playState === 'running' && a.effect?.target?.contains(drawer.querySelector('.subs-hold'))); });
    await page.locator('#subscriptionDrawer .subs-hold').hover();
    assert.ok(await page.locator('#subscriptionDrawer .subs-hold').evaluate(el => el.matches(':hover')), 'the pointer is on the button');
    await page.mouse.down();
    await page.locator('#subscriptionDrawer .subs-hold.ok').waitFor();
    await page.mouse.up();
    await page.waitForFunction(id => document.activeElement?.closest('#subsList') && document.activeElement.dataset.subId === id, below);
    assert.deepEqual(await groupsOf(page), typed.filter(group => !group[0].startsWith('域名')), 'the group goes with its last row');
    await page.locator('#subsGroupBy [data-sub-group-by="time"]').click();
    assert.equal((await groupsOf(page))[0][0], '7 天内2 项 · 共 ¥140.00', 'back by time; the overdue one was the one deleted');
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
  console.log('Subscription groups UI test passed: stopped items apart from active ones, active ones by days to the charge with counts and sums, filter/search/stop/undo keep the groups right, 按类型 groups by type and is remembered.');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
