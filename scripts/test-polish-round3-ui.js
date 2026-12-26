#!/usr/bin/env node
// Third polish round. What each place has to keep doing, at the smallest window (1333 px page):
// 1. date picker: weeks start on Monday, like every calendar page
// 2. search panel with more results than fit: the last row (keys, 查看全部搜索结果) stays in view, ↑↓ never puts the
//    active row under it
// 3. search results page: no second button, live while typing, nothing found and nothing typed each say so
// 4. order list, nothing found: no page bar under it; clearing brings it back
// 5. customer › WhatsApp: a failed read says so in the panel, with the button that reads again
// 6. renewal history: two columns that read down the left one, then down the right one
// 7. logistics query box: carrier labels that take two rows push the button down instead of sliding under it
// Customers, orders and renewals are made up.
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, h, base, day } = require('./helpers/board-page');
const { DatabaseSync } = require('node:sqlite');
const { createSubscriptionStore } = require('../mac-app/subscription-store.js');

const orders = Array.from({ length:12 }, (_, index) => ({ ...base, id:`p${index}`, num:`P-${100 + index}`, client:`Acme Studio ${index}`, amount:500 + index, paidAmount:0, stage:'production', createdAt:day(1) }));

(async () => {
  const browser = await launchBrowser();
  try {
    const { page, context, errors } = await openBoard(browser, { orders }, { width:1333, height:800, port:47986 });
    const subs = createSubscriptionStore(new DatabaseSync(':memory:'));
    const start = new Date(); start.setDate(1); start.setMonth(start.getMonth() - 2);
    const first = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-01`;
    for (const name of ['Alpha', 'Bravo', 'Cargo', 'Delta', 'Eagle']) subs.save({ name:`${name} Tool`, note:'', amount:20, currency:'USD', cycleMonths:1, startDate:first, category:'AI', color:'#5b3cc4' });
    await page.route('**/api/subscriptions', route => route.fulfill({ json:subs.list() }));
    let chat = { status:500, json:{ ok:false, message:'读取失败' } };
    await page.route('**/api/whatsapp/messages**', route => route.fulfill(chat));

    // ---- 1. date picker ----
    await page.locator('#newOrderBtn').click();
    await page.waitForFunction(() => document.getElementById('orderModal').classList.contains('open'));
    await page.locator('#orderForm [name="createdAt"]').click();
    await page.waitForFunction(() => document.getElementById('datePickerPopover')?.hidden === false);
    const picker = page.locator('#datePickerPopover');
    const text = (await picker.innerText()).replace(/\s+/g, ' ');
    assert.match(text, /一 二 三 四 五 六 日/, 'Monday first');
    const label = await picker.locator('button[aria-label*="星期"]').first().getAttribute('aria-label');
    assert.match(label, /星期一/, `the grid starts on a Monday: ${label}`);
    const [, year, month, date] = label.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/).map(Number);
    assert.equal(new Date(year, month - 1, date).getDay(), 1, 'and the weekday it names is the real one');
    await page.keyboard.press('Escape');
    await page.evaluate(() => closeOrder());
    await page.waitForFunction(() => !document.getElementById('orderModal').classList.contains('open'));

    // ---- 2. search panel ----
    await page.locator('#searchInput').click();
    await page.locator('#searchInput').fill('acme');
    await page.waitForFunction(() => document.getElementById('globalSearchPanel').classList.contains('open') && document.querySelectorAll('.global-search-result').length > 8);
    const panel = () => page.evaluate(() => {
      const rect = el => el.getBoundingClientRect();
      const box = document.getElementById('globalSearchPanel');
      const active = box.querySelector('.global-search-result.active');
      return { scrolls:box.scrollHeight > box.clientHeight + 1, bottom:rect(box).bottom, foot:rect(box.querySelector('.global-search-foot')), active:active && rect(active) };
    });
    await page.evaluate(() => { document.getElementById('globalSearchPanel').style.maxHeight = '360px'; });
    const still = await panel();
    assert.ok(still.scrolls, 'this case needs more rows than fit');
    assert.ok(still.foot.bottom <= still.bottom && still.foot.bottom > still.bottom - 4, `the last row sits at the bottom edge: ${still.foot.bottom} / ${still.bottom}`);
    for (let step = 0; step < 8; step += 1) await page.keyboard.press('ArrowDown');
    await h.quiet(page);
    const moved = await panel();
    assert.ok(moved.active.bottom <= moved.foot.top + 1, `the active row is not under it: ${moved.active.bottom} / ${moved.foot.top}`);

    // ---- 3. results page ----
    await page.locator('#globalSearchPanel [data-open-full-search]').click();
    await page.waitForFunction(() => document.querySelector('.page.active')?.id === 'page-search-results');
    assert.match(await page.locator('#fullSearchResultCount').innerText(), /^\d+ 个结果$/);
    await page.locator('#fullSearchInput').fill('zzqqxx');
    await page.waitForFunction(() => /没有找到匹配内容/.test(document.getElementById('fullSearchResultGroups').textContent));
    await page.locator('#fullSearchInput').fill('');
    await page.waitForFunction(() => /输入关键词开始搜索/.test(document.getElementById('fullSearchResultGroups').textContent));
    assert.equal(await page.locator('#fullSearchResultCount').innerText(), '');

    // ---- 4. order list ----
    await page.evaluate(() => setPage('order-list'));
    const bar = () => page.evaluate(() => document.getElementById('orderListPagination').getClientRects().length);
    assert.equal(await bar(), 1);
    await page.locator('#orderListSearch').fill('zzqqxx');
    await page.waitForFunction(() => /没有符合条件的订单/.test(document.getElementById('orderTableBody').textContent));
    assert.equal(await bar(), 0, 'nothing found: no page bar');
    await page.locator('#orderTableBody [data-order-list-reset]').click();
    await page.waitForFunction(() => document.querySelectorAll('#orderTableBody tr[data-order-list-id]').length === 12);
    assert.equal(await bar(), 1);

    // ---- 5. WhatsApp ----
    await page.evaluate(() => openCustomerModal('Acme Studio 1'));
    await page.locator('[data-customer-detail-tab="whatsapp"]').click();
    const retry = page.locator('#customerWhatsAppThread [data-whatsapp-retry]');
    await retry.waitFor();
    assert.match(await page.locator('#customerWhatsAppThread').innerText(), /聊天记录没读出来/);
    chat = { json:{ ok:true, total:1, nextBefore:null, messages:[{ seq:1, direction:'in', account:'sample', text:'hello there', kind:'text', timestamp:'2026-01-05 10:00' }] } };
    await retry.click();
    await page.waitForFunction(() => /hello there/.test(document.getElementById('customerWhatsAppThread').textContent));
    assert.equal(await page.locator('#customerWhatsAppRefresh').isVisible(), true, 'the usual row is back once there is something to read');
    await page.evaluate(() => closeCustomerModal());

    // ---- 6. renewal history ----
    await page.evaluate(() => { setPage('subscriptions'); loadSubscriptions(); });
    await page.waitForFunction(() => subscriptionState.items?.length === 5);
    await page.evaluate(() => setPage('subs-history'));
    await page.locator('#subsHistory .subs-h-row').first().waitFor();
    await h.quiet(page);
    const rows = await page.evaluate(() => [...document.querySelector('#subsHistory .subs-h-list').children].map(row => ({ x:Math.round(row.getBoundingClientRect().left), y:Math.round(row.getBoundingClientRect().top) })));
    assert.equal(rows.length, 5);
    assert.ok(rows[0].x === rows[1].x && rows[1].x === rows[2].x && rows[0].y < rows[1].y && rows[1].y < rows[2].y, `the first three run down the left column: ${JSON.stringify(rows)}`);
    assert.ok(rows[3].x > rows[0].x && rows[3].y === rows[0].y && rows[4].y === rows[1].y, `the rest run down the right one, on the same lines: ${JSON.stringify(rows)}`);

    // ---- 7. logistics query box ----
    await page.evaluate(() => setPage('logistics'));
    await page.locator('#trackingLookupInput').fill('1234567890\n871032796510\n1Z999AA10123456784\nabc');
    await page.waitForFunction(() => document.querySelectorAll('#trackingDetect .ship-pill').length === 4);
    const gap = await page.evaluate(() => document.getElementById('trackingLookupBtn').getBoundingClientRect().top - Math.max(...[...document.querySelectorAll('#trackingDetect > *')].map(el => el.getBoundingClientRect().bottom)));
    assert.ok(gap >= 4, `the labels end above the button: ${gap}`);

    assert.deepEqual(errors, []);
    await context.close();
    console.log('Polish round 3 UI passed: Monday-first date picker, search panel footer, results page, empty order list, WhatsApp retry, renewal history columns, logistics labels.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
