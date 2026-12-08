#!/usr/bin/env node
// 续费页顶部「今天」票据卡：票据外形和扇子摆法是照用户给的手机参考图量出来的（2026-12-08）。
// 这里量页面上真实画出来的东西：票据高宽比、后排张数和左右分布、从左到右按日期排、最里一对的角度和缩放、
// 扇子不压到日期尺、不出卡片、默认窗口下伸到标题和合计之间但不盖住它们；只有一项时没有后排。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { html } = require('./helpers/page-source');

const now = new Date('2026-03-18T07:00:00+08:00');
// 默认窗口和最小窗口（1200×720 的窗口在 0.9 倍以上的缩放下，页面至少有这么宽）。
const DEFAULT_VIEW = { width:1600, height:1022 };
const SMALL_VIEW = { width:1200, height:692 };

// 编出来的续费项：月付，下一笔从 3月19日起一天一笔。
function storeWith(count) {
  const store = createSubscriptionStore(new DatabaseSync(':memory:'));
  for (let index = 0; index < count; index += 1) {
    const day = String(19 + index).padStart(2, '0');
    store.save({ name:`服务 ${index + 1}`, amount:10 + index, currency:'CNY', cycleMonths:1, startDate:`2026-01-${day}`, category:'其他', color:'#2f6fde' });
  }
  return store;
}

// The front ticket's lines are placed absolutely; WebKit's innerText does not break lines between absolutely placed boxes,
// so the lines are read one by one.
async function frontTicketLines(page) {
  return (await page.locator('#subsHero .subs-tk.front > *').allInnerTexts()).map(text => text.trim()).filter(Boolean).join('\n');
}
async function openApp(browser, store, viewport, errors) {
  const context = await browser.newContext({ viewport, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
  const page = await context.newPage();
  await page.clock.setFixedTime(now);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
    if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
    if (pathname === '/api/subscriptions') return route.fulfill({ json:store.list() });
    return route.fulfill({ json:{ ok:true } });
  });
  await page.goto('http://127.0.0.1:47999/trade-order-system.html#subscriptions');
  await page.locator('#subsHero .subs-tk.front').waitFor();
  // 前排票据弹入（subsPop）停稳再量。
  await page.waitForFunction(() => document.querySelector('#subsHero .subs-tk.front').getAnimations().every(animation => animation.playState === 'finished'));
  return { context, page };
}

// 页面上量出来的扇子：每张票据的包围盒、中心、角度和缩放（从 transform 矩阵读），加上卡片、标题、合计和日期尺第一根刻度。
function readFan(page) {
  return page.evaluate(() => {
    const rect = element => { const box = element.getBoundingClientRect(); return { left:box.left, right:box.right, top:box.top, bottom:box.bottom, width:box.width, height:box.height }; };
    const front = document.querySelector('#subsHero .subs-tk.front');
    const behind = [...document.querySelectorAll('#subsHero .subs-tk:not(.front)')].map(ticket => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(ticket).transform);
      const box = rect(ticket);
      return { date:ticket.dataset.subFan.split('|')[1], box, x:(box.left + box.right) / 2,
        angle:Math.atan2(matrix.b, matrix.a) * 180 / Math.PI, scale:Math.hypot(matrix.a, matrix.b),
        // 没有被转动、缩放之前的框：offsetWidth / offsetHeight
        width:ticket.offsetWidth, height:ticket.offsetHeight };
    });
    return {
      front:{ ...rect(front), width:front.offsetWidth, height:front.offsetHeight, x:(rect(front).left + rect(front).right) / 2 },
      behind,
      card:rect(document.querySelector('#subsHero .subs-next')),
      title:rect(document.querySelector('#subsHero .subs-next-when span')),
      sum:rect(document.querySelector('#subsHero .subs-next-sum')),
      tick:rect(document.querySelector('#subsHero .subs-ruler span'))
    };
  });
}
const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const near = (actual, expected, tolerance, message) => assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} is not ${expected} ± ${tolerance}`);

function checkOrder(fan, message) {
  const sorted = [...fan.behind].sort((a, b) => a.x - b.x);
  sorted.slice(1).forEach((ticket, index) => assert.ok(sorted[index].date <= ticket.date, `${message}: ${sorted.map(t => t.date).join(' ')} runs by date from left to right`));
}

(async () => {
  const browser = await chromium.launch({ headless:true });
  const errors = [];
  try {
    // Ten charges: nine wait behind the front one, eight of them show, four on each side.
    const store = storeWith(10);
    for (const viewport of [DEFAULT_VIEW, SMALL_VIEW]) {
      const { context, page } = await openApp(browser, store, viewport, errors);
      const fan = await readFan(page);
      const where = `${viewport.width}×${viewport.height}`;
      // The ticket is 164:250, front and back the same box.
      near(fan.front.height / fan.front.width, 1.5238, .01, `${where} front ticket height ÷ width`);
      fan.behind.forEach(ticket => assert.deepEqual([ticket.width, ticket.height], [fan.front.width, fan.front.height], `${where} tickets behind share the front box`));
      assert.ok(fan.front.width >= 144 && fan.front.width <= 225, `${where} ticket width ${fan.front.width} stays within 144–225`);
      assert.equal(fan.behind.length, 8, `${where} at most eight tickets behind`);
      assert.deepEqual([fan.behind.filter(t => t.x < fan.front.x).length, fan.behind.filter(t => t.x > fan.front.x).length], [4, 4], `${where} four on each side`);
      checkOrder(fan, where);
      // The pair next to the front one: ±9.65°, scaled to .9; the outermost pair ±21.93° at .82.
      const byDistance = [...fan.behind].sort((a, b) => Math.abs(a.x - fan.front.x) - Math.abs(b.x - fan.front.x));
      byDistance.slice(0, 2).forEach(ticket => { near(Math.abs(ticket.angle), 9.65, .05, `${where} inner angle`); near(ticket.scale, .9, .002, `${where} inner scale`); });
      assert.deepEqual(byDistance.slice(0, 2).map(t => Math.sign(t.angle)).sort(), [-1, 1], `${where} the inner pair leans out to both sides`);
      byDistance.slice(-2).forEach(ticket => { near(Math.abs(ticket.angle), 21.93, .05, `${where} outer angle`); near(ticket.scale, .82, .002, `${where} outer scale`); });
      // The fan stays above the ruler's first tick and inside the card; the front ticket leaves the heading's second line
      // and the 30-day total alone.
      const all = [fan.front, ...fan.behind.map(t => t.box)];
      all.forEach(box => assert.ok(box.bottom <= fan.tick.top, `${where} a ticket (bottom ${box.bottom}) reaches into the ruler (${fan.tick.top})`));
      assert.ok(Math.min(...all.map(box => box.left)) >= fan.card.left && Math.max(...all.map(box => box.right)) <= fan.card.right, `${where} the fan stays inside the card`);
      if (viewport === DEFAULT_VIEW) {
        // A wide card lifts the fan into the space between the heading and the total (the narrow one has no room there).
        assert.ok(!overlaps(fan.front, fan.title), `${where} the front ticket covers the heading's second line`);
        assert.ok(!overlaps(fan.front, fan.sum), `${where} the front ticket covers the 30-day total`);
        assert.ok(fan.front.top < fan.title.bottom, `${where} the front ticket rises beside the heading`);
        // A ticket brought to the front keeps the rest in date order.
        await page.evaluate(() => [...document.querySelectorAll('#subsHero .subs-tk:not(.front)')].sort((a, b) => b.getBoundingClientRect().x - a.getBoundingClientRect().x)[0].click());
        await page.waitForFunction(() => document.querySelector('#subsHero .subs-tk.front').getAnimations().every(animation => animation.playState === 'finished'));
        const picked = await readFan(page);
        assert.equal(picked.behind.length, 8);
        checkOrder(picked, `${where} after a pick`);
        assert.match(await page.locator('#subsHero .subs-next-when').innerText(), /第 9 笔$/, 'the rightmost ticket was the ninth charge');
      }
      await context.close();
    }

    // Three charges: one behind on each side.
    {
      const { context, page } = await openApp(browser, storeWith(3), DEFAULT_VIEW, errors);
      const fan = await readFan(page);
      assert.deepEqual(fan.behind.map(t => Math.sign(t.x - fan.front.x)).sort(), [-1, 1]);
      checkOrder(fan, 'three charges');
      await context.close();
    }
    // One charge: the front ticket alone.
    {
      const { context, page } = await openApp(browser, storeWith(1), DEFAULT_VIEW, errors);
      assert.equal(await page.locator('#subsHero .subs-tk:not(.front)').count(), 0);
      assert.match(await frontTicketLines(page), /^服\s+服务 1\s+月付\s+¥10\.00$/);
      await context.close();
    }
    assert.deepEqual(errors, []);
    console.log('subscription fan UI test passed');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
