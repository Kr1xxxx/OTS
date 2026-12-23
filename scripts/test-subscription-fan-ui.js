#!/usr/bin/env node
// 续费页顶部「今天」票据卡：票据外形和扇子摆法是照用户给的手机参考图量出来的（2026-12-08）。
// 这里量页面上真实画出来的东西：票据高宽比、后排张数和左右分布、从左到右按日期排、最里一对的角度和缩放、
// 扇子不压到日期尺、不出卡片、默认窗口下伸到标题和合计之间但不盖住它们；只有一项时没有后排。
// 悬停或键盘焦点落在后排票据上，左上角写出那一笔（几天后、日期、名称和金额），扇子不动，移开变回去；
// 翻到后面的票以后左上角多一个「回到下一笔」，看别的票时先藏起来，点了回到第一笔（2026-12-09）。
// 页面往上滚、票据走到顶栏底下时，顶栏和搜索框在上面，不被前排票据盖住（2026-12-15）。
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
  // The app data arrives apart from the subscriptions and draws the hero again: before that drawing the fan can look settled
  // and then pop in once more under the measurements (WebKit CI, 2026-12-23: the front ticket read at 99.7 % of its size).
  await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
  // 票据弹入（subsPop）、挪位（transform 过渡）和整页入场都停稳再量。
  // Every finite animation of the page, not only the tickets': the page's own entry (page-enter, a rise of the whole
  // hero) moves the tickets too, and a box read during its last frames is off by a fraction of a pixel (macOS CI).
  await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running' || animation.effect?.getTiming().iterations === Infinity));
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
// 后排票据露在外面、鼠标指得到的一点（票据转过、互相压着，包围盒中心不一定是它自己）。
// Asked again until a point is found (up to 5 s; null after that): the hero is drawn three times while the page loads
// (subscriptions, then the app data), and on a slow WebKit runner a later drawing could replace or still be moving the
// tickets when the test asked once (main 18516a8, 2026-12-10: "the leftmost ticket shows somewhere").
async function visiblePoint(page, selector) {
  const found = await page.waitForFunction(sel => {
    const ticket = document.querySelector(sel);
    if (!ticket || ticket.getAnimations().some(animation => animation.playState === 'running')) return false;
    const box = ticket.getBoundingClientRect();
    for (let y = box.top + 4; y < box.bottom; y += 4) {
      for (let x = box.left + 4; x < box.right; x += 4) {
        if (document.elementFromPoint(x, y) === ticket) return { x, y };
      }
    }
    return false;
  }, selector, { timeout:5000 }).catch(() => null);
  return found ? found.jsonValue() : null;
}
const whenText = page => page.locator('#subsHero .subs-next-when').innerText();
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
      if (viewport === SMALL_VIEW) {
        // Scrolled until the front ticket runs under the top bar: the bar and its search box stay on top (the front
        // ticket's z-index once reached past the bar's, 2026-12-15).
        await page.mouse.move(viewport.width / 2, viewport.height - 100);
        for (let step = 0; step < 10; step += 1) {
          const under = await page.evaluate(() => document.querySelector('#subsHero .subs-tk.front').getBoundingClientRect().top < document.querySelector('.topbar .search').getBoundingClientRect().top);
          if (under) break;
          await page.mouse.wheel(0, 40);
          await page.waitForTimeout(100);
        }
        const hits = await page.evaluate(() => {
          const ticket = document.querySelector('#subsHero .subs-tk.front').getBoundingClientRect();
          const search = document.querySelector('.topbar .search').getBoundingClientRect();
          const left = Math.max(ticket.left, search.left), right = Math.min(ticket.right, search.right);
          const top = Math.max(ticket.top, search.top), bottom = Math.min(ticket.bottom, search.bottom);
          if (left >= right || top >= bottom) return null;
          const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
          return { inBar:Boolean(hit?.closest('.topbar')), inFan:Boolean(hit?.closest('.subs-fan')) };
        });
        assert.ok(hits, `${where} scrolled until the front ticket runs under the search box`);
        assert.deepEqual(hits, { inBar:true, inFan:false }, `${where} the search box stays above the front ticket`);
      }
      if (viewport === DEFAULT_VIEW) {
        // A wide card lifts the fan into the space between the heading and the total (the narrow one has no room there).
        assert.ok(!overlaps(fan.front, fan.title), `${where} the front ticket covers the heading's second line`);
        assert.ok(!overlaps(fan.front, fan.sum), `${where} the front ticket covers the 30-day total`);
        assert.ok(fan.front.top < fan.title.bottom, `${where} the front ticket rises beside the heading`);
        // Pointing at a ticket behind says which charge it is in the heading; nothing in the fan moves but that ticket's lift.
        const leftmost = [...fan.behind].sort((a, b) => a.x - b.x)[0];
        const leftSel = `#subsHero [data-sub-fan$="|${leftmost.date}"]`;
        const leftName = (await page.locator(leftSel).getAttribute('aria-label')).match(/^看 (.+)，/)[1];
        const leftAmount = 10 + Number(leftName.replace('服务 ', '')) - 1;
        const point = await visiblePoint(page, leftSel);
        assert.ok(point, 'the leftmost ticket shows somewhere');
        await page.mouse.move(point.x, point.y);
        await page.waitForFunction(() => document.querySelector('#subsHero .subs-next-peek'));
        const days = Math.round((Date.parse(`${leftmost.date}T00:00:00+08:00`) - Date.parse('2026-03-18T00:00:00+08:00')) / 864e5);
        assert.match(await whenText(page), new RegExp(`^${days} 天后\\s+周. · 3月${Number(leftmost.date.slice(8))}日\\s+${leftName} · ¥${leftAmount}\\.00$`), 'the heading names the ticket under the pointer');
        assert.equal(await page.locator(leftSel).getAttribute('title'), null, 'no system tooltip repeats it');
        const peeked = await readFan(page);
        // To 1/100 px: WebKit re-rasterises the fan into a layer while one ticket lifts, and the rest then read 0.0003 px off.
        const settled = box => Object.fromEntries(Object.entries(box).map(([key, value]) => [key, Math.round(value * 100) / 100]));
        assert.deepEqual(settled(peeked.front), settled(fan.front), 'the front ticket stays put while peeking');
        const place = ({ left, top, height }) => ({ left, top, height });
        assert.deepEqual(place(peeked.title), place(fan.title), 'the heading keeps its place and height');
        peeked.behind.filter(t => t.date !== leftmost.date).forEach(t => assert.deepEqual(settled(t.box), settled(fan.behind.find(o => o.date === t.date).box), `${where} ticket ${t.date} stays put while peeking`));
        await page.mouse.move(2, 2);
        await page.waitForFunction(() => !document.querySelector('#subsHero .subs-next-peek'));
        assert.match(await whenText(page), /下一笔扣费$/, 'moving away brings the next charge back to the heading');
        // Keyboard focus on a ticket behind says the same.
        await page.locator(leftSel).focus();
        assert.match(await whenText(page), new RegExp(`${leftName} · ¥`), 'focus names the ticket too');
        await page.locator(leftSel).evaluate(ticket => ticket.blur());
        await page.waitForFunction(() => !document.querySelector('#subsHero .subs-next-peek'));
        assert.equal(await page.locator('#subsHero .subs-next-back').count(), 0, 'no way back while the next charge is in front');
        // A ticket brought to the front keeps the rest in date order.
        await page.evaluate(() => [...document.querySelectorAll('#subsHero .subs-tk:not(.front)')].sort((a, b) => b.getBoundingClientRect().x - a.getBoundingClientRect().x)[0].click());
        await page.waitForFunction(() => [...document.querySelectorAll('#subsHero .subs-tk')].every(ticket => ticket.getAnimations().every(animation => animation.playState === 'finished')));
        const picked = await readFan(page);
        assert.equal(picked.behind.length, 8);
        checkOrder(picked, `${where} after a pick`);
        assert.match(await page.locator('#subsHero .subs-next-when').innerText(), /第 9 笔$/, 'the rightmost ticket was the ninth charge');
        // 「回到下一笔」 sits under the heading, clear of the tickets; it steps aside while another ticket is named, and brings the first charge back.
        const back = page.locator('#subsHero .subs-next-back');
        assert.equal(await back.innerText(), '回到下一笔');
        const backBox = await back.boundingBox();
        assert.ok(backBox.y >= picked.title.bottom, 'the button is below the heading');
        assert.equal(await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('.subs-next-back')), { x:backBox.x + backBox.width / 2, y:backBox.y + backBox.height / 2 }), true, 'nothing in the fan covers the button');
        assert.deepEqual(picked.front, fan.front, 'the button takes no room: the front ticket is where it was');
        const other = await visiblePoint(page, '#subsHero .subs-fan > .subs-tk:first-child');
        await page.mouse.move(other.x, other.y);
        await page.waitForFunction(() => document.querySelector('#subsHero .subs-next-peek'));
        assert.equal(await back.evaluate(button => getComputedStyle(button).visibility), 'hidden', 'the button steps aside while another ticket is named');
        await page.mouse.move(2, 2);
        await page.waitForFunction(() => !document.querySelector('#subsHero .subs-next-peek'));
        assert.equal(await back.evaluate(button => getComputedStyle(button).visibility), 'visible');
        await back.click();
        await page.waitForFunction(() => /下一笔扣费$/.test(document.querySelector('#subsHero .subs-next-when').innerText));
        assert.equal(await back.count(), 0);
        assert.equal(await page.evaluate(() => document.activeElement?.matches('#subsHero .subs-tk.front')), true, 'focus goes to the front ticket');
        // A real click on a ticket behind: another ticket slides under the pointer, but the heading keeps the charge just picked
        // (and its way back) until the pointer moves; the click blurs the picked ticket, which used to let the one underneath in.
        const pickPoint = await visiblePoint(page, leftSel);
        await page.mouse.click(pickPoint.x, pickPoint.y);
        await page.waitForFunction(() => [...document.querySelectorAll('#subsHero .subs-tk')].every(ticket => ticket.getAnimations().every(animation => animation.playState === 'finished')));
        await page.waitForTimeout(200);
        assert.equal(await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('[data-sub-fan]')), pickPoint), true, 'another ticket is under the pointer now');
        assert.match(await whenText(page), /第 \d+ 笔$/, 'the heading stays on the ticket just picked while the pointer rests');
        assert.equal(await back.evaluate(button => getComputedStyle(button).visibility), 'visible', 'and the way back shows');
        await page.mouse.move(pickPoint.x + 6, pickPoint.y + 6, { steps:3 });
        await page.waitForFunction(() => document.querySelector('#subsHero .subs-next-peek'));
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
