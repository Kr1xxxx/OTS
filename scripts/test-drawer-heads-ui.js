#!/usr/bin/env node
// 四种抽屉（订单、日历当天、任务、续费）的顶部一个排法：离上边一样远，第一行一样高，标题字号一样，操作按钮一样高，
// × 一样大、一样的灰、停在同一个位置，头部和内容同一个底色。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { launchBrowser, openBoard, base, day } = require('./helpers/board-page');

const orders = [{ ...base, id:'d1', num:'S100', client:'Acme Hair', stage:'production', amount:800, paidAmount:200, orderType:'定金订单', updated:`${day(1)} 10:00` }];

// 正开着的那个抽屉：量头部的位置和字。
const head = (page, drawer) => page.locator(drawer).evaluate(backdrop => {
  const panel = backdrop.querySelector('[role="dialog"]');
  const close = panel.querySelector('[aria-label="关闭"]');
  const title = document.getElementById(panel.getAttribute('aria-labelledby'));
  const box = panel.getBoundingClientRect(), x = close.getBoundingClientRect();
  const background = el => { for (let at = el; at; at = at.parentElement) { const color = getComputedStyle(at).backgroundColor; if (!/, 0\)$|\/ 0\)$|transparent/.test(color)) return color; } return ''; };
  const actions = [...close.parentElement.querySelectorAll('button')].filter(button => button !== close && button.offsetWidth && !button.classList.contains('order-detail-copy'));
  return {
    close:[Math.round(x.top - box.top), Math.round(box.right - x.right), x.width, x.height, getComputedStyle(close).color],
    title:[getComputedStyle(title).fontSize, getComputedStyle(title).fontWeight],
    actions:[...new Set(actions.map(button => button.offsetHeight))],
    sameBackground:background(title) === background(panel.querySelector('.modal-body, .subs-db'))
  };
});

(async () => {
  const browser = await launchBrowser();
  const store = createSubscriptionStore(new DatabaseSync(':memory:'));
  store.save({ name:'Alpha AI', amount:100, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-01-22', category:'AI', paymentMethod:'支付宝' });
  try {
    for (const theme of ['light', 'dark']) {
      const { page, context, errors } = await openBoard(browser, { orders }, { theme });
      await page.route('**/api/subscriptions', route => route.fulfill({ json:store.list() }));
      const settled = selector => page.waitForFunction(selector => {
        const backdrop = document.querySelector(selector);
        return backdrop.classList.contains('open') && !backdrop.getAnimations({ subtree:true }).some(item => item.playState === 'running');
      }, selector);
      const seen = {};
      const look = async (name, selector, open, close) => {
        await open();
        await settled(selector);
        seen[name] = await head(page, selector);
        await page.evaluate(close);
      };
      await look('order', '#orderDetailDrawer', () => page.evaluate(() => { openOrderDetail('d1'); }), () => { setModalOpenState('orderDetailDrawer', false); });
      await look('calendar', '#calendarTaskDrawer', () => page.evaluate(date => { openCalendarTaskDrawer(date); }, day(1)), () => { setModalOpenState('calendarTaskDrawer', false); });
      await look('task', '#myTaskDrawer', () => page.evaluate(() => { setModalOpenState('myTaskDrawer', true); }), () => { setModalOpenState('myTaskDrawer', false); });
      await look('renewal', '#subscriptionDrawer', async () => {
        await page.evaluate(() => { setPage('subscriptions'); });
        await page.evaluate(() => loadSubscriptions());
        await page.waitForFunction(() => subscriptionState.items.length === 1);
        await page.evaluate(() => { openSubscriptionDetail(subscriptionState.items[0].id); });
      }, () => { closeSubscriptionDetail(); });

      for (const [name, at] of Object.entries(seen)) {
        assert.deepEqual(at.close, seen.order.close, `${theme} ${name}：× 的位置、大小和颜色`);
        assert.deepEqual(at.close.slice(2, 4), [36, 36]);
        assert.deepEqual(at.title, ['20px', '600'], `${theme} ${name}：标题`);
        assert.deepEqual(at.actions, ['order', 'renewal'].includes(name) ? [32] : [], `${theme} ${name}：操作按钮的高`);
        assert.equal(at.sameBackground, true, `${theme} ${name}：头部和内容同一个底色`);
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('drawer heads share one layout: ok');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
