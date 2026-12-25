#!/usr/bin/env node
// 付款方式余额：本月卡上每个付款方式写余额和够不够扣，点开记余额；弹窗里改数字、改日期时跟着算已扣多少、
// 接下来几笔扣完各剩多少、哪一笔不够扣；保存、清除、另一个窗口改过时不覆盖。顶部票据在不够扣的那一笔上提醒。
// 余额只走 /api/subscriptions/wallet，不碰订单保存。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { h } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

const now = new Date('2026-03-18T10:00:00+08:00');

(async () => {
  const store = createSubscriptionStore(new DatabaseSync(':memory:'));
  store.save({ name:'ChatGPT Plus', amount:20, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:'2025-11-18', category:'AI', paymentMethod:'信用卡', color:'#10a37f' });
  store.save({ name:'阿里云域名', amount:69, currency:'CNY', cycleUnit:'month', cycleCount:12, startDate:'2025-03-25', category:'域名', paymentMethod:'支付宝', color:'#e8590c' });
  store.save({ name:'iCloud', amount:21, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-01-25', category:'云服务', paymentMethod:'支付宝', color:'#3b82f6' });
  store.save({ name:'Netflix', amount:30, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-01-03', category:'其他', paymentMethod:'支付宝', color:'#e50914' });
  // ¥100 on March 1; Netflix took ¥30 on the 3rd, so about ¥70 now. On the 25th the domain (¥69) leaves ¥1 and iCloud (¥21) cannot be paid.
  store.setWallet({ method:'支付宝', balance:100, currency:'CNY', asOf:'2026-03-01' });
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
        try {
          const result = pathname === '/api/subscriptions' ? store.list()
            : pathname === '/api/subscriptions/save' ? store.save(body.item)
            : pathname === '/api/subscriptions/wallet' ? store.setWallet(body)
            : pathname === '/api/subscriptions/options' ? store.setOptions(body) : store.setRate(body);
          return route.fulfill({ json:result });
        } catch (error) {
          return route.fulfill({ status:error.status || 500, json:{ ok:false, message:error.message, ...(error.publicDetails || {}) } });
        }
      }
      return route.fulfill({ json:{ ok:true } });
    });
    await page.goto('http://127.0.0.1:47999/trade-order-system.html#subscriptions');
    await page.locator('#subsList .subs-row').first().waitFor();
    await h.quiet(page);
    const card = method => page.locator(`#subsHero [data-subs-wallet="${method}"]`);
    const modal = page.locator('#subscriptionWalletModal');

    // The month card: 支付宝 shows the balance left after Netflix and the day it runs short; it comes first.
    assert.equal(await page.locator('#subsHero .subs-method').first().getAttribute('data-subs-wallet'), '支付宝', 'a balance that runs short soon comes first');
    assert.match(await card('支付宝').getAttribute('class'), /\bhas-w bad\b/);
    assert.equal(await card('支付宝').locator('.subs-method-w').innerText(), '余额 ¥70.00 · 3月25日 不够扣');
    assert.equal(await card('支付宝').getAttribute('aria-label'), '支付宝，余额 ¥70.00，3月25日 不够扣，点开改余额');
    assert.equal(await card('支付宝').locator('.subs-mic.brand use').getAttribute('href'), '#b-alipay', '支付宝 shows its own mark');
    // A method without a balance: no hidden 记余额 line any more, the row is a button with an arrow and a tooltip.
    assert.equal(await card('信用卡').evaluate(row => row.tagName), 'BUTTON');
    assert.equal(await card('信用卡').locator('.subs-method-w').count(), 0);
    assert.equal(await card('信用卡').locator('.subs-method-go use').getAttribute('href'), '#i-chev');
    assert.equal(await card('信用卡').getAttribute('title'), '记余额');
    assert.equal(await card('信用卡').locator('.subs-mic.brand').count(), 0, 'a plain card has no brand mark');
    // The middle cell: what is still to pay, 已扣完 when nothing is; when nothing of the month is paid yet it says 还没扣
    // instead of writing the total a second time.
    const methodCells = () => page.locator('#subsHero .subs-method > small').allInnerTexts();
    assert.deepEqual(await methodCells(), ['待扣 ¥90.00', '已扣完']);
    assert.deepEqual(await page.evaluate(() => {
      const today = subscriptionLocalDate();
      const { items, usdCnyRate:rate } = subscriptionState;
      const unpaid = subscriptionChargesBetween(items, '2026-03-01', '2026-03-31', rate, today).map(charge => ({ ...charge, paid:false }));
      const box = document.createElement('div');
      box.innerHTML = subscriptionMonthCardHtml(unpaid, subscriptionSummary(items, today, rate), rate, new Map(), today);
      return [...box.querySelectorAll('.subs-method')].map(row => `${row.querySelector('.subs-method-t').textContent} ${row.querySelector(':scope > small').textContent}`);
    }), ['信用卡 还没扣', '支付宝 还没扣']);

    // The bell says it a week ahead; the detail of a record paid that way shows the balance next to the method.
    assert.deepEqual(await page.evaluate(() => subscriptionReminders().filter(reminder => reminder.id.startsWith('renew-wallet-')).map(({ title, countdown, timeLabel, sub }) => ({ title, countdown, timeLabel, sub }))),
      [{ title:'支付宝 余额不够', countdown:'7 天后', timeLabel:'03-25 扣费', sub:'iCloud 要扣 ¥21.00，那时只剩 ¥1.00' }]);
    assert.deepEqual(await page.evaluate(() => subscriptionReminders('2026-03-10').filter(reminder => reminder.id.startsWith('renew-wallet-')).length), 0, 'not earlier than a week');
    await page.evaluate(() => subscriptionGoToDetail(subscriptionState.items.find(item => item.name === 'Netflix').id));
    await page.locator('#subscriptionDrawer.open').waitFor();
    assert.match(await page.locator('#subscriptionDrawer').innerText(), /付款方式\s+支付宝 · 余额 ¥70\.00，3月25日 不够扣/);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('subscriptionDrawer').classList.contains('open'));

    // The ticket of the charge that cannot be paid says so.
    await page.evaluate(() => [...document.querySelectorAll('#subsHero [data-sub-fan]')].find(ticket => ticket.getAttribute('aria-label').startsWith('看 iCloud')).click());
    assert.equal(await page.locator('#subsHero .subs-tk.front .subs-tk-u.warn').innerText(), '支付宝余额不够');
    await page.evaluate(() => [...document.querySelectorAll('#subsHero [data-sub-fan]')].find(ticket => ticket.getAttribute('aria-label').startsWith('看 阿里云')).click());
    assert.equal(await page.locator('#subsHero .subs-tk.front .subs-tk-u.warn').count(), 0, 'the domain itself is still paid');

    // Open 支付宝: today's estimate is filled in; changing the amount and the day recalculates below.
    await card('支付宝').click();
    await page.locator('#subscriptionWalletModal.open').waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'subscriptionWalletAmount');
    assert.equal(await page.locator('#subscriptionWalletTitle').innerText(), '支付宝 余额');
    assert.equal(await page.locator('#subscriptionWalletSub').innerText(), '上次记的是 3月1日 的 ¥100.00');
    assert.equal(await modal.locator('#subscriptionWalletAmount').inputValue(), '70');
    assert.equal(await modal.locator('#subscriptionWalletAsOf').inputValue(), '2026-03-18');
    assert.equal(await modal.locator('.subs-wr-sum').innerText(), '3月25日 不够扣\niCloud 要扣 ¥21.00，那时只剩 ¥1.00。撑满一年还要充 ¥611.00');
    assert.deepEqual(await modal.locator('.subs-wr-list li').evaluateAll(rows => rows.slice(0, 3).map(row => row.innerText.replace(/\s+/g, ' '))),
      ['阿里云域名 3月25日 周三 −¥69.00 剩 ¥1.00', 'iCloud 3月25日 周三 −¥21.00 剩 −¥20.00', 'Netflix 4月3日 周五 −¥30.00 剩 −¥50.00']);
    assert.equal(await modal.locator('.subs-wr-list li.bad').count(), 4, 'every row from the shortfall on is short');
    await modal.locator('#subscriptionWalletAmount').fill('100');
    await modal.locator('#subscriptionWalletAsOf').fill('2026-03-01');
    await modal.locator('#subscriptionWalletAsOf').dispatchEvent('change');
    assert.equal(await page.locator('#subscriptionWalletHint').innerText(), '之后已扣 1 笔共 ¥30.00，现在约 ¥70.00');
    await modal.locator('#subscriptionWalletAsOf').fill('2026-03-30');
    await modal.locator('#subscriptionWalletAsOf').dispatchEvent('change');
    assert.equal(await page.locator('#subscriptionWalletHint').innerText(), '只能记今天或以前的余额');
    await page.locator('#subscriptionWalletSave').click();
    assert.equal(await page.locator('#subscriptionWalletError').innerText(), '请选今天或以前的日期');

    // Save ¥800 as of today: a year of charges fits, so the card says how many are covered.
    await modal.locator('#subscriptionWalletAsOf').fill('2026-03-18');
    await modal.locator('#subscriptionWalletAmount').fill('800');
    await modal.locator('#subscriptionWalletAmount').dispatchEvent('change');
    assert.match(await modal.locator('.subs-wr-sum').innerText(), /^一年内都够扣\n接下来 \d+ 笔扣完约剩 ¥\d+\.\d\d$/);
    await page.locator('#subscriptionWalletSave').click();
    await page.waitForFunction(() => !document.getElementById('subscriptionWalletModal').classList.contains('open'));
    assert.deepEqual(store.list().wallets, { 支付宝:{ balance:800, currency:'CNY', asOf:'2026-03-18' } });
    await page.locator('#toast .toast-item', { hasText:'已记下 支付宝 余额 ¥800.00' }).waitFor();
    assert.equal(await card('支付宝').locator('.subs-method-w').innerText(), '余额 ¥800.00 · 一年内够扣');
    assert.match(await card('支付宝').getAttribute('class'), /\bhas-w ok\b/);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.subsWallet), '支付宝', 'focus returns to the card');

    // Unchanged: saving closes without recording today's estimate as a new balance.
    await card('支付宝').click();
    await page.locator('#subscriptionWalletModal.open').waitFor();
    await page.locator('#subscriptionWalletSave').click();
    await page.waitForFunction(() => !document.getElementById('subscriptionWalletModal').classList.contains('open'));
    assert.equal(store.list().wallets.支付宝.balance, 800);

    // Another window changed the balance meanwhile: the save is refused and the latest number is shown.
    await card('支付宝').click();
    await page.locator('#subscriptionWalletModal.open').waitFor();
    store.setWallet({ method:'支付宝', balance:300, currency:'CNY', asOf:'2026-03-18' });
    await modal.locator('#subscriptionWalletAmount').fill('650');
    await page.locator('#subscriptionWalletSave').click();
    await page.locator('#subscriptionWalletError.in').waitFor();
    assert.equal(await page.locator('#subscriptionWalletError').innerText(), '这个余额已在别处改过，请看最新的数再保存');
    assert.equal(store.list().wallets.支付宝.balance, 300);
    assert.match(await card('支付宝').locator('.subs-method-w').innerText(), /^余额 ¥300\.00 · /);
    await page.locator('#subscriptionWalletSave').click();
    await page.waitForFunction(() => !document.getElementById('subscriptionWalletModal').classList.contains('open'));
    assert.equal(store.list().wallets.支付宝.balance, 650, 'saving again after seeing the latest number goes through');

    // Another window changed only a balance: coming back to this one reads it (the refresh used to compare everything
    // but the balances, and kept showing the old one).
    store.setWallet({ method:'支付宝', balance:640, currency:'CNY', asOf:'2026-03-18' });
    await page.evaluate(() => reloadSubscriptionsQuietly({ force:true }));
    assert.match(await card('支付宝').locator('.subs-method-w').innerText(), /^余额 ¥640\.00 · /);

    // A method without a balance: empty amount, USD for PayPal-like names only; Esc closes a clean dialog.
    await card('信用卡').click();
    await page.locator('#subscriptionWalletModal.open').waitFor();
    assert.equal(await modal.locator('#subscriptionWalletAmount').inputValue(), '');
    assert.equal(await modal.locator('[data-wallet-currency] [aria-pressed="true"]').innerText(), 'CNY');
    assert.equal(await page.locator('#subscriptionWalletClear').isVisible(), false);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('subscriptionWalletModal').classList.contains('open'));

    // 不再记余额 drops it; the card offers 记余额 again.
    await card('支付宝').click();
    await page.locator('#subscriptionWalletModal.open').waitFor();
    await page.locator('#subscriptionWalletClear').click();
    await page.waitForFunction(() => !document.getElementById('subscriptionWalletModal').classList.contains('open'));
    assert.deepEqual(store.list().wallets, {});
    assert.equal(await card('支付宝').locator('.subs-method-w').count(), 0);
    assert.equal(await card('支付宝').getAttribute('title'), '记余额');

    // A manual renewal renewed early (its 03-20 period already confirmed): the money is gone now, not on the 20th,
    // and it is not taken a second time on that day; the dialog names it.
    store.save({ name:'early.test', amount:10, currency:'CNY', cycleUnit:'month', cycleCount:12, startDate:'2025-03-20', category:'域名', paymentMethod:'支付宝', autoRenew:false, renewedThrough:'2026-03-20', color:'#3b82f6' });
    store.setWallet({ method:'支付宝', balance:100, currency:'CNY', asOf:'2026-03-01' });
    await page.evaluate(() => loadSubscriptions());
    await card('支付宝').locator('.subs-method-w.bad').waitFor();
    assert.equal(await card('支付宝').locator('.subs-method-w').innerText(), '余额 ¥60.00 · 3月25日 不够扣', 'Netflix ¥30 and the early renewal ¥10 are both taken');
    assert.equal(await page.evaluate(() => subscriptionWalletRun('支付宝', subscriptionState.wallets.支付宝, subscriptionState.items, '2026-03-21', subscriptionState.usdCnyRate).current), 60, 'nothing more is taken on the 20th');
    await card('支付宝').click();
    await page.locator('#subscriptionWalletModal.open').waitFor();
    // Today's estimate as of today: the early renewal is already in that number, nothing is taken twice.
    assert.equal(await modal.locator('#subscriptionWalletAmount').inputValue(), '60');
    assert.equal(await page.locator('#subscriptionWalletHint').innerText(), '');
    assert.equal(await modal.locator('.subs-wr-list li', { hasText:'early.test' }).count(), 0, 'the early renewal is not listed as still to come');
    assert.match(await modal.locator('.subs-wr-sum').innerText(), /只剩 ¥60\.00/);
    // A balance from March 1: everything paid since, the early renewal too, is taken and named.
    await modal.locator('#subscriptionWalletAmount').fill('100');
    await modal.locator('#subscriptionWalletAsOf').fill('2026-03-01');
    await modal.locator('#subscriptionWalletAsOf').dispatchEvent('change');
    assert.equal(await page.locator('#subscriptionWalletHint').innerText(), '之后已扣 2 笔共 ¥40.00，现在约 ¥60.00；提前续好的 early.test（¥10.00）也已从余额里减掉');
    // Saved as today's ¥61: the early renewal is remembered as already paid from it.
    await modal.locator('#subscriptionWalletAmount').fill('61');
    await modal.locator('#subscriptionWalletAsOf').fill('2026-03-18');
    await modal.locator('#subscriptionWalletAsOf').dispatchEvent('change');
    await page.locator('#subscriptionWalletSave').click();
    await page.waitForFunction(() => !document.getElementById('subscriptionWalletModal').classList.contains('open'));
    const earlyId = store.list().items.find(item => item.name === 'early.test').id;
    assert.deepEqual(store.list().wallets.支付宝, { balance:61, currency:'CNY', asOf:'2026-03-18', settled:[`${earlyId}|2026-03-20`] });
    assert.equal(await page.evaluate(() => subscriptionWalletRun('支付宝', subscriptionState.wallets.支付宝, subscriptionState.items, '2026-03-21', subscriptionState.usdCnyRate).current), 61, 'not taken again on the 20th after saving');

    // A manual renewal that is overdue and not confirmed when the balance is written down (due 03-10, today 03-18): the
    // money is still in that number, so it is taken once the renewal is confirmed. It used to be missed for good.
    const late = store.save({ name:'late.test', amount:25, currency:'CNY', cycleUnit:'month', cycleCount:12, startDate:'2025-03-10', category:'域名', paymentMethod:'支付宝', autoRenew:false, renewedThrough:'2025-03-10', color:'#3b82f6' }).item;
    await page.evaluate(() => loadSubscriptions());
    await card('支付宝').click();
    await page.locator('#subscriptionWalletModal.open').waitFor();
    await modal.locator('#subscriptionWalletAmount').fill('200');
    await modal.locator('#subscriptionWalletAmount').dispatchEvent('change');
    assert.equal(await page.locator('#subscriptionWalletHint').innerText(), '还没续的 late.test（¥25.00）等点了「已续费」再减');
    await page.locator('#subscriptionWalletSave').click();
    await page.waitForFunction(() => !document.getElementById('subscriptionWalletModal').classList.contains('open'));
    assert.deepEqual(store.list().wallets.支付宝.owed, [`${late.id}|2026-03-10`]);
    assert.match(await card('支付宝').locator('.subs-method-w').innerText(), /^余额 ¥200\.00 · /, 'nothing is taken before it is confirmed');
    store.save({ ...late, renewedThrough:'2026-03-10' });
    await page.evaluate(() => loadSubscriptions());
    await page.waitForFunction(() => document.querySelector('#subsHero [data-subs-wallet="支付宝"]').innerText.includes('¥175.00'));

    // The estimate went below zero (a top-up nobody wrote down): the dialog opens with −¥25 filled in, and saving it
    // unchanged closes it. It used to answer 「只填数字」 to its own number. A negative number can be saved too.
    store.setWallet({ method:'支付宝', balance:15, currency:'CNY', asOf:'2026-03-01' });
    await page.evaluate(() => loadSubscriptions());
    await page.waitForFunction(() => document.querySelector('#subsHero [data-subs-wallet="支付宝"]').innerText.includes('已透支 ¥50.00'));
    await card('支付宝').click();
    await page.locator('#subscriptionWalletModal.open').waitFor();
    assert.equal(await modal.locator('#subscriptionWalletAmount').inputValue(), '-50');
    await page.locator('#subscriptionWalletSave').click();
    await page.waitForFunction(() => !document.getElementById('subscriptionWalletModal').classList.contains('open'));
    assert.equal(store.list().wallets.支付宝.balance, 15);
    await card('支付宝').click();
    await page.locator('#subscriptionWalletModal.open').waitFor();
    await modal.locator('#subscriptionWalletAmount').fill('−12.5');
    await page.locator('#subscriptionWalletSave').click();
    await page.waitForFunction(() => !document.getElementById('subscriptionWalletModal').classList.contains('open'));
    assert.equal(store.list().wallets.支付宝.balance, -12.5);

    store.setWallet({ method:'支付宝', balance:100, currency:'CNY', asOf:'2026-03-01' });
    await page.evaluate(() => loadSubscriptions());
    await card('支付宝').locator('.subs-method-w.bad').waitFor();

    // Payment marks: Stripe has its own; Apple Pay and Google Pay use the Apple and Google marks (their 「Pay」 wordmarks
    // cannot be read at 12px); the mark is drawn in the color the rule gives it, not black (black on black in dark).
    assert.deepEqual(await page.evaluate(() => ['Stripe', 'Apple Pay', 'Google Pay'].map(method => subscriptionMethodIconHtml(method).match(/href="([^"]+)"/)[1])),
      ['#b-stripe', '#b-apple', '#b-google']);
    await page.evaluate(() => applyTheme('dark'));
    assert.equal(await card('支付宝').locator('.subs-mic.brand svg').evaluate(svg => getComputedStyle(svg).fill), 'rgb(255, 255, 255)');

    // The smallest window: the rows go to two lines so the names are never cut.
    await page.setViewportSize({ width:1222, height:800 });
    await h.frames(page);
    assert.deepEqual(await page.locator('#subsHero .subs-method-t').evaluateAll(names => names.filter(name => name.scrollWidth > name.clientWidth).map(name => name.textContent)), [],
      'no payment method name is cut at 1222px');

    // Both themes and three widths: the month card fits.
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => applyTheme(value), theme);
      for (const width of [1360, 900, 390]) {
        await page.setViewportSize({ width, height:900 });
        await h.frames(page);
        const overflow = await page.evaluate(() => ({
          page:document.documentElement.scrollWidth > window.innerWidth + 1,
          tooWide:[...document.querySelectorAll('#subsHero :is(.subs-month, .subs-methods, .subs-method)')].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)
        }));
        assert.deepEqual(overflow, { page:false, tooWide:[] }, `the month card must fit at ${width}px in ${theme} theme`);
        if (process.env.UI_SCREENSHOT) await page.screenshot({ path:`${process.env.UI_SCREENSHOT}.${theme}.${width}.png` });
      }
    }
    assert.equal(orderSaves, 0, 'balances never save order data');
    assert.deepEqual(errors, []);
    console.log('Subscription wallet UI test passed: balance and shortfall on the month card, ticket warning, live recalculation, save, unchanged save, conflict, clear, themes and widths.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
