#!/usr/bin/env node
// 续费列表上今天扣费 / 今天到期的行有一个「已扣费 / 已续费」：真鼠标点一下就记下这一笔（不打开详情），
// 倒计时变绿「今天已扣费 / 今天已续费」、按钮收起、铃铛不再提醒；手动续费同时顺延到下一期；提示里能撤销；重开页面还在。
// 明天才扣的没有这个按钮。顶部票据卡前排是今天这一笔时左上角也有同一个按钮，详情里也有；每天都扣的不用确认，日历直接打勾。真实 mac-app/server.js（临时数据目录），日期都按今天往前后推，不写死。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { launchBrowser, h } = require('./helpers/board-page');
const { freePortSync } = require('./helpers/free-port');

const root = path.resolve(__dirname, '..');
const pad = n => String(n).padStart(2, '0');
const localDate = (date = new Date()) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const addDays = (text, days) => { const [y, m, d] = text.split('-').map(Number); return localDate(new Date(y, m - 1, d + days)); };

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-subscription-confirm-'));
  const port = freePortSync();
  const token = `subscription-confirm-${process.pid}`;
  const env = { ...process.env, TRADE_APP_PORT:String(port), TRADE_APP_DATA_DIR:dataDir, TRADE_API_TOKEN:token, TRADE_APP_NO_OPEN:'1' };
  const server = spawn(process.execPath, [path.join(root, 'mac-app', 'server.js')], { env, stdio:'ignore' });
  let browser;
  try {
    const url = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 200 && !ready; i++) {
      try { ready = (await fetch(`${url}/api/health`)).ok; } catch (_) { await new Promise(r => setTimeout(r, 50)); }
    }
    assert.ok(ready, 'server starts');
    const api = async (route, body) => {
      const response = await fetch(url + route, { method:body ? 'POST' : 'GET', headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json' }, ...(body ? { body:JSON.stringify(body) } : {}) });
      const data = await response.json();
      assert.ok(response.ok, `${route}: ${data.message}`);
      return data;
    };
    const record = async name => (await api('/api/subscriptions')).items.find(item => item.name === name);

    const today = localDate();
    const short = date => date.slice(0, 4) === today.slice(0, 4) ? date.slice(5) : date;
    // Auto-renewing monthly, first charged today; a manual renewal due today (renewed up to yesterday); one charged tomorrow.
    await api('/api/subscriptions/save', { item:{ name:'Cloudflare', amount:5, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:today, category:'云服务', provider:'Cloudflare', paymentMethod:'Stripe', color:'#f38020' } });
    await api('/api/subscriptions/save', { item:{ name:'域名续费', amount:69, currency:'CNY', cycleUnit:'month', cycleCount:12, startDate:today, autoRenew:false, renewedThrough:addDays(today, -1), category:'其他', provider:'阿里云', color:'#e8590c' } });
    await api('/api/subscriptions/save', { item:{ name:'Figma', amount:15, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:addDays(today, -3), category:'工具效率', provider:'Figma', color:'#a259ff' } });
    // Charged every day: nothing to confirm, today's charge is simply done.
    await api('/api/subscriptions/save', { item:{ name:'每日接口', amount:1, currency:'CNY', cycleUnit:'day', cycleCount:1, startDate:addDays(today, -3), category:'云服务', color:'#2f9e44' } });
    await api('/api/subscriptions/save', { item:{ name:'Notion', amount:10, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:addDays(today, 1), category:'工具效率', provider:'Notion', color:'#333333' } });

    browser = await launchBrowser();
    const context = await browser.newContext({ viewport:{ width:1440, height:920 }, locale:'zh-CN' });
    await context.addInitScript(() => { try { localStorage.setItem('ots-greet-v1', new Date().toISOString().slice(0, 10)); } catch (_) {} });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const open = async () => {
      await page.goto(`${url}/trade-order-system.html?token=${token}`);
      await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
      await page.evaluate(() => setPage('subscriptions'));
      await page.locator('#subsList .subs-row').first().waitFor();
    };
    await open();
    const row = name => page.locator('#subsList .subs-row', { hasText:name });
    const pillText = async name => (await row(name).locator('.subs-pill').textContent()).replace(/\s+/g, ' ').trim();
    // The calendar month of today: how many green checks each day's icons carry (today, three days ago, tomorrow).
    const calendarChecks = async () => {
      await page.evaluate(() => setPage('subs-calendar'));
      await page.locator('#subsCalendar .subs-cal-cell.today').waitFor();
      const checks = await page.evaluate(days => days.map(day => {
        const cell = document.querySelector(`#subsCalendar [data-subs-cal-day="${day}"]`);
        return cell ? cell.querySelectorAll('.subs-cal-ics .subs-cal-ok').length : null;
      }), [today, addDays(today, -3), addDays(today, 1)]);
      await page.evaluate(() => setPage('subscriptions'));
      await page.locator('#subsList .subs-row').first().waitFor();
      return checks;
    };
    const reminderIds = () => page.evaluate(() => subscriptionReminders().map(item => item.id));

    // ---- 1. Today's rows carry the button beside the countdown; tomorrow's does not ----
    assert.equal(await pillText('Cloudflare'), `${short(today)} 今天扣费`);
    assert.equal((await row('Cloudflare').locator('.subs-row-done').innerText()).trim(), '已扣费');
    assert.equal((await row('域名续费').locator('.subs-row-done').innerText()).trim(), '已续费');
    assert.equal(await row('Notion').locator('.subs-row-done').count(), 0, 'a charge tomorrow has nothing to confirm');
    assert.equal(await row('每日接口').locator('.subs-row-done').count(), 0, 'a daily charge has nothing to confirm');
    // The button sits on the countdown's line, left of it, so the countdowns still start at the same x in every row.
    const layout = await row('Cloudflare').evaluate(el => {
      const box = sel => el.querySelector(sel).getBoundingClientRect();
      const pill = box('.subs-pill');
      const done = box('.subs-row-done');
      return { sameLine:Math.abs((pill.top + pill.bottom) / 2 - (done.top + done.bottom) / 2) < 1.5, before:done.right <= pill.left, pillLeft:Math.round(pill.left - el.getBoundingClientRect().left), nameCut:el.querySelector('.subs-name').scrollWidth > el.querySelector('.subs-name').clientWidth };
    });
    const notionPillLeft = await row('Notion').evaluate(el => Math.round(el.querySelector('.subs-pill').getBoundingClientRect().left - el.getBoundingClientRect().left));
    assert.deepEqual(layout, { sameLine:true, before:true, pillLeft:notionPillLeft, nameCut:false });
    assert.ok((await reminderIds()).some(id => id.startsWith('renew-') && id.endsWith('-d0')), 'the bell reminds of today\'s charge');
    // Calendar: a charge already made has a green check; today's waits for the confirmation; tomorrow's has none.
    // (Three days ago can fall outside the month grid in the first days of a month: null then.)
    const [todayBefore, pastBefore, tomorrowBefore] = await calendarChecks();
    assert.equal(todayBefore, 1, 'only the daily charge is checked today before any confirmation');
    assert.ok(pastBefore === null || pastBefore === 2, `the charges three days ago (Figma and the daily one) are checked: ${pastBefore}`);
    assert.ok(tomorrowBefore === null || tomorrowBefore === 0);

    // ---- 2. Automatic charge: one click records it, the row turns green, the drawer stays shut, the bell goes quiet ----
    await h.click(page, row('Cloudflare').locator('.subs-row-done'), 'Cloudflare 已扣费');
    await page.locator('#toast .toast-item', { hasText:'Cloudflare 今天已扣费 $5.00' }).waitFor();
    await row('Cloudflare').locator('.subs-pill.green').waitFor();
    assert.equal(await pillText('Cloudflare'), `${short(today)} 今天已扣费`);
    assert.equal(await row('Cloudflare').locator('.subs-row-done').count(), 0, 'confirmed: the button is gone');
    assert.equal(await page.locator('#subscriptionDrawer.open').count(), 0, 'the click does not open the drawer');
    const cloudflare = await record('Cloudflare');
    assert.equal(cloudflare.extra.confirmedCharge, today);
    assert.equal(cloudflare.renewedThrough, '', 'an automatic charge has no renewed-through date to move');
    const cloudflareId = cloudflare.id;
    assert.ok(!(await reminderIds()).some(id => id.startsWith(`renew-${cloudflareId}-`)), 'the bell no longer reminds of it');

    // Undo from the toast puts the reminder and the button back.
    await h.clickUndo(page, 'Cloudflare 今天已扣费');
    await row('Cloudflare').locator('.subs-row-done').waitFor();
    assert.equal((await record('Cloudflare')).extra.confirmedCharge, undefined);
    assert.ok((await reminderIds()).some(id => id.startsWith(`renew-${cloudflareId}-`)));
    await h.click(page, row('Cloudflare').locator('.subs-row-done'), 'Cloudflare 已扣费 again');
    await row('Cloudflare').locator('.subs-pill.green').waitFor();

    // ---- 3. Manual renewal: recorded as renewed through today, rolls on to next year, today it still says 今天已续费 ----
    await h.click(page, row('域名续费').locator('.subs-row-done'), '域名续费 已续费');
    await page.locator('#toast .toast-item', { hasText:'域名续费 今天已续费 ¥69.00' }).waitFor();
    await row('域名续费').locator('.subs-pill.green').waitFor();
    assert.equal(await pillText('域名续费'), `${short(today)} 今天已续费`);
    const domain = await record('域名续费');
    assert.equal(domain.renewedThrough, today);
    assert.equal(domain.extra.confirmedCharge, today);
    const nextDue = await page.evaluate(id => subscriptionSchedule(findSubscription(id), subscriptionLocalDate(), subscriptionRates()).nextCharge, domain.id);
    assert.ok(nextDue > today, `the manual renewal moved on to ${nextDue}`);
    assert.match(await row('域名续费').locator('.subs-pill').getAttribute('title'), new RegExp(`下次到期 ${nextDue}`));

    // ---- 4. A reload keeps both confirmations ----
    await open();
    assert.equal(await pillText('Cloudflare'), `${short(today)} 今天已扣费`);
    assert.equal(await pillText('域名续费'), `${short(today)} 今天已续费`);
    assert.equal(await page.locator('#subsList .subs-row-done').count(), 0);
    assert.equal((await calendarChecks())[0], 3, 'both of today\'s confirmed charges (and the daily one) are checked in the calendar');

    // ---- 5. Phone width: the button drops to the countdown's line and stays inside the row ----
    await api('/api/subscriptions/save', { item:{ ...(await record('Cloudflare')), extra:{}, baseUpdatedAt:(await record('Cloudflare')).updatedAt } });
    await page.setViewportSize({ width:470, height:900 });
    await open();
    await row('Cloudflare').locator('.subs-row-done').waitFor();
    const narrow = await row('Cloudflare').evaluate(el => {
      const r = el.getBoundingClientRect();
      const pill = el.querySelector('.subs-pill').getBoundingClientRect();
      const done = el.querySelector('.subs-row-done').getBoundingClientRect();
      const price = el.querySelector('.subs-amt small').getBoundingClientRect();
      return { inside:done.right <= r.right && done.bottom <= r.bottom, sameLine:Math.abs(pill.top - done.top) < 1.5, apart:done.left >= pill.right, underPrice:done.top >= price.bottom };
    });
    assert.deepEqual(narrow, { inside:true, sameLine:true, apart:true, underPrice:true });

    // ---- 6. The ticket card on top: today's charge in front has the same 已扣费 at its top left ----
    // (域名续费 has rolled on to next year, so Cloudflare, still unconfirmed, is the front ticket.)
    await page.setViewportSize({ width:1440, height:920 });
    await open();
    const heroDone = page.locator('#subsHero .subs-next-done');
    await heroDone.waitFor();
    assert.equal((await heroDone.innerText()).trim(), '已扣费');
    assert.equal(await page.locator('#subsHero .subs-tk.front .subs-tk-n').innerText(), 'Cloudflare');
    assert.match(await page.locator('#subsHero .subs-next-when span').innerText(), /下一笔扣费/);
    // The month list in the calendar does not call today's unconfirmed charge 已扣 (its day card says 今天扣费).
    await page.evaluate(() => setPage('subs-calendar'));
    await page.locator('#subsCalendar .subs-cal-cell.today').waitFor();
    assert.equal(await page.locator('#subsCalendar .subs-cal-r', { hasText:'Cloudflare' }).filter({ has:page.locator('.subs-cal-paid') }).count(), 0, 'not 已扣 before it is confirmed');
    await page.evaluate(() => setPage('subscriptions'));
    await heroDone.waitFor();
    await h.click(page, heroDone, 'ticket card 已扣费');
    await page.locator('#toast .toast-item', { hasText:'Cloudflare 今天已扣费 $5.00' }).waitFor();
    await page.locator('#subsHero .subs-next-done').waitFor({ state:'detached' });
    assert.match(await page.locator('#subsHero .subs-next-when span').innerText(), /今天已扣费/);
    assert.equal(await page.locator('#subscriptionDrawer.open').count(), 0, 'the click does not open the drawer');
    assert.equal((await record('Cloudflare')).extra.confirmedCharge, today);
    await row('Cloudflare').locator('.subs-pill.green').waitFor();

    // ---- 7. The drawer has it too ----
    await api('/api/subscriptions/save', { item:{ ...(await record('Cloudflare')), extra:{} }, baseUpdatedAt:(await record('Cloudflare')).updatedAt });
    await open();
    await h.click(page, row('Cloudflare').locator('.subs-name'), 'open Cloudflare');
    const drawerDone = page.locator('#subscriptionDrawer.open [data-sub-action="confirm-today"]');
    await drawerDone.waitFor();
    assert.match(await drawerDone.innerText(), /已扣费/);
    await h.click(page, drawerDone, 'drawer 已扣费');
    await page.locator('#toast .toast-item', { hasText:'Cloudflare 今天已扣费' }).waitFor();
    await drawerDone.waitFor({ state:'detached' });
    assert.equal((await record('Cloudflare')).extra.confirmedCharge, today);

    assert.deepEqual(errors, []);
    console.log('Subscription confirm-today UI test passed: 已扣费 / 已续费 on today\'s rows, the ticket card and the drawer, one click without the drawer, green countdown, bell quiet, undo, reload, phone width.');
  } finally {
    await browser?.close();
    server.kill();
    fs.rmSync(dataDir, { recursive:true, force:true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
