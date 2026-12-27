#!/usr/bin/env node
// 续费「日历」子页：月历每天的合计和图标、点一天看当天每一笔、本月报告（较上月、上下月、6 个月柱子）、本月全部扣费、
// 翻月和「今天」、年视图，深浅色和三种宽度不横向溢出。续费数据只走 /api/subscriptions，不碰订单保存。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { h } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

// 2026-03-18 is a Wednesday; March starts on a Sunday, so the Monday-first grid opens on Feb 23 and runs six weeks.
const now = new Date('2026-03-18T10:00:00+08:00');

(async () => {
  const store = createSubscriptionStore(new DatabaseSync(':memory:'));
  store.save({ name:'ChatGPT Plus', amount:20, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:'2025-11-18', category:'AI', paymentMethod:'信用卡', color:'#10a37f' });
  store.save({ name:'阿里云域名', amount:69, currency:'CNY', cycleUnit:'month', cycleCount:12, startDate:'2025-03-25', category:'域名', paymentMethod:'支付宝', color:'#e8590c' });
  store.save({ name:'iCloud', amount:21, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-01-25', category:'云服务', paymentMethod:'支付宝', color:'#3b82f6' });
  store.save({ name:'Netflix', amount:30, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-01-03', category:'其他', paymentMethod:'支付宝', color:'#e50914' });
  const errors = [];
  let orderSaves = 0;
  const browser = await chromium.launch({ headless:true });
  try {
    const context = await browser.newContext({ viewport:{ width:1440, height:920 }, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
    const page = await context.newPage();
    await page.clock.setFixedTime(now);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
      if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
      if (pathname === '/api/save') { orderSaves += 1; return route.fulfill({ json:{ ok:true, revision:2 } }); }
      if (pathname.startsWith('/api/subscriptions')) {
        const body = request.postData() ? JSON.parse(request.postData()) : {};
        const result = pathname === '/api/subscriptions' ? store.list()
          : pathname === '/api/subscriptions/save' ? store.save(body.item)
          : pathname === '/api/subscriptions/options' ? store.setOptions(body) : store.setRate(body);
        return route.fulfill({ json:result });
      }
      return route.fulfill({ json:{ ok:true } });
    });
    await page.goto('http://127.0.0.1:47999/trade-order-system.html#subscriptions');
    await page.locator('#subsList .subs-row').first().waitFor();
    await page.locator('#navSubs [data-page="subs-calendar"]').click();
    const box = page.locator('#subsCalendar');
    await box.locator('.subs-cal-cell').first().waitFor();
    await h.quiet(page);
    assert.equal(await page.locator('.page-title').innerText(), '续费日历');
    assert.equal(await page.locator('#navSubs .nav-sub-item.active').innerText(), '日历');
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2026年3月');
    // The head reads left to right: previous, the title, next, 今天; the 月 | 年 switch is at the right end of the page.
    const head = async () => page.evaluate(() => Object.fromEntries(Object.entries({
      prev:'[data-subs-cal-shift="-1"]', title:'#subsCalTitle', next:'[data-subs-cal-shift="1"]', today:'[data-subs-cal-shift="0"]', mode:'#subsCalMode', page:'#subsCalendar'
    }).map(([name, selector]) => { const { left, right, top, height } = document.querySelector(`#page-subs-calendar ${selector}`).getBoundingClientRect(); return [name, { left, right, middle:top + height / 2 }]; })));
    const at = await head();
    for (const [left, right] of [['prev', 'title'], ['title', 'next'], ['next', 'today'], ['today', 'mode']]) assert.ok(at[left].right <= at[right].left, `${left} is left of ${right}`);
    assert.ok(Math.abs(at.prev.left - at.page.left) <= 1 && Math.abs(at.mode.right - at.page.right) <= 1, 'the arrows start at the left edge, the switch ends at the right edge');
    for (const name of ['title', 'next', 'today', 'mode']) assert.ok(Math.abs(at[name].middle - at.prev.middle) <= 1, `${name} is on the line of the arrows`);
    // A longer title (2025年12月) leaves the arrows where they are.
    for (let i = 0; i < 3; i += 1) await page.locator('[data-subs-cal-shift="-1"]').click();
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2025年12月');
    assert.ok(Math.abs((await head()).next.left - at.next.left) <= 0.5, 'the next arrow stays put from month to month');
    await page.locator('[data-subs-cal-shift="0"]').click();
    await h.quiet(page);
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2026年3月');

    // The grid: whole weeks from Monday Feb 23 to Sunday Apr 5; days of the next month are dimmed, today is marked.
    const cells = box.locator('.subs-cal-cell');
    assert.equal(await cells.count(), 42);
    assert.equal(await cells.first().getAttribute('data-subs-cal-day'), '2026-02-23');
    assert.equal(await cells.last().getAttribute('data-subs-cal-day'), '2026-04-05');
    assert.equal(await box.locator('.subs-cal-cell.out').count(), 6 + 5);
    assert.equal(await box.locator('.subs-cal-cell.today').getAttribute('data-subs-cal-day'), '2026-03-18');
    // Two charges on the 25th: the day's total and both icons, the bigger one first.
    const day25 = box.locator('[data-subs-cal-day="2026-03-25"]');
    assert.equal(await day25.locator('.subs-cal-d').innerText(), '25\n¥90');
    assert.deepEqual(await day25.locator('.subs-cal-ics .subs-ic use').evaluateAll(uses => uses.map(use => use.getAttribute('href'))), ['#b-alibabacloud', '#b-icloud']);
    assert.equal(await day25.getAttribute('aria-label'), '3月25日 周三，2 笔 ¥90.00');
    assert.equal(await box.locator('[data-subs-cal-day="2026-03-18"] .subs-cal-d').innerText(), '18\n¥142');

    // Today is picked on arrival: its charge with the period it pays for and the yuan amount. Not confirmed yet in the list
    // (已扣费), so it says 今天扣费 and its icon has no green check.
    assert.equal(await box.locator('.subs-cal-cell.sel').getAttribute('data-subs-cal-day'), '2026-03-18');
    assert.equal(await box.locator('.subs-cal-dh').innerText(), '3月18日 周三\n今天');
    assert.deepEqual(await box.locator('.subs-cal-dc').allInnerTexts(), ['ChatGPT Plus\n信用卡 · 月付\n3月18日 – 4月17日\n$20.00\n今天扣费 · ≈¥142.00']);
    assert.equal(await box.locator('[data-subs-cal-day="2026-03-18"] .subs-cal-ok').count(), 0);
    // Another day: both charges still to come; clicking the picked day again clears the pick.
    await day25.click();
    assert.equal(await box.locator('.subs-cal-dh').innerText(), '3月25日 周三\n7 天后');
    assert.deepEqual(await box.locator('.subs-cal-dc .subs-cal-dc-a > small').allInnerTexts(), ['预计', '预计']);
    assert.match(await box.locator('.subs-cal-dc').first().innerText(), /阿里云域名\n支付宝 · 年付\n3月25日 – 2027年3月24日\n¥69\.00/);
    await box.locator('[data-subs-cal-day="2026-03-25"]').click();
    assert.equal(await box.locator('.subs-cal-cell.sel').count(), 0);
    assert.equal(await box.locator('.subs-cal-none').first().innerText(), '点日历上的一天，看当天扣了哪几项');

    // Month report: March 262.00 (142 + 69 + 21 + 30), 90.00 still to pay; February 193.00 (142 + 30 + 21); April 193.00 ahead.
    const report = box.locator('.subs-cal-rep');
    assert.equal(await report.locator('.subs-cal-lb').innerText(), '本月续费支出');
    assert.equal(await report.locator('.subs-cal-tot').innerText(), '¥262.00');
    assert.match(await report.locator('.subs-cal-sub').innerText(), /^4 笔 · 待扣 ¥90\.00\s+\+36% 较上月$/);
    assert.equal(await report.locator('.subs-cal-pn').innerText(), '2月\n¥193.00\n4月\n¥193.00\n预计');
    const bars = report.locator('.subs-cal-bar');
    assert.deepEqual(await bars.locator('em').allInnerTexts(), ['10月', '11月', '12月', '1月', '2月', '3月']);
    assert.equal(await report.locator('.subs-cal-bar.on em').innerText(), '3月');
    // The month list: every charge by day, paid ones marked; today's is not 已扣 until it is confirmed (same as the day card).
    const all = box.locator('.subs-cal-all');
    assert.deepEqual(await all.locator('.subs-cal-g h4').allInnerTexts(), ['3', '18', '25']);
    assert.deepEqual(await all.locator('.subs-cal-r').allInnerTexts(), ['Netflix\n已扣\n¥30.00', 'ChatGPT Plus\n$20.00', '阿里云域名\n¥69.00', 'iCloud\n¥21.00']);
    assert.equal(await all.locator('.subs-cal-g h4.today').innerText(), '18');
    // One charge per line: the day's dot sits on the line of its first charge, the next charge of that day goes under it.
    const lines = await all.locator('.subs-cal-g').evaluateAll(groups => groups.map(group => {
      const dot = group.querySelector('h4 span').getBoundingClientRect();
      return { dot:dot.top + dot.height / 2, rows:[...group.querySelectorAll('.subs-cal-r')].map(row => { const box = row.getBoundingClientRect(); return { top:box.top, bottom:box.bottom, left:box.left }; }) };
    }));
    lines.forEach(({ dot, rows }) => {
      assert.ok(dot > rows[0].top && dot < rows[0].bottom, 'the day dot is on the line of its first charge');
      rows.slice(1).forEach((row, index) => { assert.ok(row.top >= rows[index].bottom - 1); assert.equal(row.left, rows[0].left); });
    });
    assert.equal(new Set(lines.flatMap(line => line.rows.map(row => row.left))).size, 1, 'every charge starts at the same left edge');
    // A row opens the detail drawer over the calendar.
    await all.locator('.subs-cal-r', { hasText:'iCloud' }).click();
    await page.locator('#subscriptionDrawer.open').waitFor();
    assert.match(await page.locator('#subscriptionDrawer').innerText(), /iCloud/);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('subscriptionDrawer').classList.contains('open'));
    assert.equal(await page.locator('.page.active').getAttribute('id'), 'page-subs-calendar');

    // Turning pages: next month, a bar back to January, 今天 back to March with today picked.
    await page.locator('[data-subs-cal-shift="1"]').click();
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2026年4月');
    assert.equal(await box.locator('.subs-cal-lb').innerText(), '2026年4月续费支出');
    await box.locator('.subs-cal-bar[data-subs-cal-month="2026-01"]').click();
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2026年1月');
    await page.locator('[data-subs-cal-shift="0"]').click();
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2026年3月');
    assert.equal(await box.locator('.subs-cal-cell.sel').getAttribute('data-subs-cal-day'), '2026-03-18');
    // A day of the next month shown in the grid turns the page to that month.
    await box.locator('[data-subs-cal-day="2026-04-03"]').click();
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2026年4月');
    assert.equal(await box.locator('.subs-cal-cell.sel').getAttribute('data-subs-cal-day'), '2026-04-03');

    // Year view: twelve small months; March has its four charges; a month opens its month view.
    await page.locator('#subsCalMode [data-subs-cal-mode="year"]').click();
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2026年');
    const months = box.locator('.subs-cal-ym');
    assert.equal(await months.count(), 12);
    assert.equal(await months.nth(2).locator('.subs-cal-ym-h').innerText(), '3月\n4 笔 · ¥262.00');
    assert.equal(await months.nth(2).getAttribute('class'), 'subs-cal-ym cur');
    assert.equal(await months.nth(2).locator('i.has').count(), 3);
    assert.equal(await months.nth(2).locator('i.has b').innerText(), '2', 'two charges on the 25th');
    // 6, 4, 3, 2 or 1 months a row, so the last row is always full: 4 in the default window, 3 in the smallest one.
    const perRow = () => months.evaluateAll(list => list.filter(card => Math.round(card.getBoundingClientRect().top) === Math.round(list[0].getBoundingClientRect().top)).length);
    for (const [width, height, expected] of [[1600, 1022, 4], [1222, 800, 3], [1440, 920, null], [2200, 1100, null], [900, 900, null], [390, 900, null]]) {
      await page.setViewportSize({ width, height });
      await h.frames(page);
      const count = await perRow();
      if (expected) assert.equal(count, expected, `${expected} months a row at ${width}px`);
      assert.equal(12 % count, 0, `${count} months a row at ${width}px leaves the last row short`);
    }
    await page.setViewportSize({ width:1440, height:920 });
    await h.frames(page);
    // 按年看时翻年也有动作（卡片里的内容滑进来），翻回来还是 2026 年。
    assert.ok(await page.evaluate(() => {
      document.querySelector('[data-subs-cal-shift="1"]').click();
      return document.querySelector('#subsCalendar .subs-cal-ym > *').getAnimations().length;
    }));
    await page.locator('[data-subs-cal-shift="-1"]').click();
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2026年');
    await months.nth(4).click();
    assert.equal(await page.locator('#subsCalTitle').innerText(), '2026年5月');
    assert.equal(await page.locator('#subsCalMode [aria-pressed="true"]').innerText(), '月');

    // Both themes and three widths fit without scrolling sideways.
    await page.locator('[data-subs-cal-shift="0"]').click();
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => applyTheme(value), theme);
      for (const width of [1360, 900, 390]) {
        await page.setViewportSize({ width, height:900 });
        await h.frames(page);
        const overflow = await page.evaluate(() => ({
          page:document.documentElement.scrollWidth > window.innerWidth + 1,
          tooWide:[...document.querySelectorAll('#page-subs-calendar :is(.subs-cal-card, .subs-cal-rep, .subs-cal-all, .subs-cal-dc, .subs-cal-head)')]
            .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)
        }));
        assert.deepEqual(overflow, { page:false, tooWide:[] }, `the calendar must fit at ${width}px in ${theme} theme`);
        if (process.env.UI_SCREENSHOT) await page.screenshot({ path:`${process.env.UI_SCREENSHOT}.${theme}.${width}.png`, fullPage:true });
      }
    }
    assert.equal(orderSaves, 0, 'the calendar never saves order data');
    assert.deepEqual(errors, []);
    console.log('Subscription calendar UI test passed: grid days, totals and icons, picked day with periods, month report and bars, month list, detail, paging, year view, themes and widths.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
