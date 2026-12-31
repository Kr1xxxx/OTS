#!/usr/bin/env node
// 工作台顶部五张数字卡（用户 2026-11-20 和 2026-12-31 两次嫌高、留白多）：
// 1. 两套样式、三种宽度下，整张不超过 104 高，五张一样高；小字只占一行；
// 2. 小字不出现省略号：放不下的那几段整段不显示，看得见的都是完整的；常见的两段在他用的宽度上都看得见；
// 3. 业绩目标卡写着还差多少（超过了写超出多少），进度条和百分数同一行；
// 4. 待办种类多时只列两类（物流出问题的在前），剩下的并成「其他 N」，加起来还是总数。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, h, base, day, month } = require('./helpers/board-page');
const { freePortSync } = require('./helpers/free-port');

const order = (id, extra = {}) => ({ ...base, id, num:id.toUpperCase(), client:`Height ${id}`, amount:1000, paidAmount:300, stage:'production', createdAt:day(1), ...extra });
const orders = [order('k1'), order('k2', { amount:4000 }), order('k3', { amount:3001, urgentOrder:true })];

const cards = page => page.evaluate(() => [...document.querySelectorAll('.stats > .stat')].map(card => {
  const sub = card.querySelector('.stat-sub');
  const box = sub.getBoundingClientRect();
  const style = getComputedStyle(sub);
  return {
    id:card.id || 'amountStat', height:card.getBoundingClientRect().height, subHeight:box.height,
    gapBelow:card.getBoundingClientRect().bottom - box.bottom, clamp:style.webkitLineClamp, overflow:style.textOverflow,
    parts:[...sub.querySelectorAll('.meta-bit')].map(bit => {
      const rect = bit.getBoundingClientRect();
      return { text:bit.textContent.replace(/^ · /, ''), overflow:getComputedStyle(bit).textOverflow, shown:getComputedStyle(bit).opacity === '1', whole:Math.abs(rect.top - box.top) < 2 && rect.right <= box.right + 0.6 && bit.scrollWidth <= bit.clientWidth + 1 };
    })
  };
}));

(async () => {
  const browser = await launchBrowser();
  try {
    const { page, errors, dialogs } = await openBoard(browser, { orders, performanceTargets:{ [month]:10000 } }, { port:freePortSync() });
    // 环比只在上个月有单时才有，这里直接填上他截图里的那几段字。
    const fill = () => page.evaluate(() => {
      const set = (id, parts) => { document.getElementById(id).innerHTML = statSubHtml(parts); };
      set('statAmountSub', ['比 11 月同期 +26%', '12 单']);
      set('statPaymentSub', ['历史累计', '没有待收款']);
      set('statTasksSub', ['补运单号 7', '物流异常 1']);
      fitStatSubs();
    });
    for (const skin of ['day', '']) {
      await page.evaluate(skin => { if (skin) document.documentElement.dataset.skin = skin; else delete document.documentElement.dataset.skin; }, skin);
      for (const width of [1600, 1580, 1333, 1180]) {
        await page.setViewportSize({ width, height:1022 });
        await page.waitForFunction(width => window.innerWidth === width, width);
        await fill();
        await h.quiet(page);
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        const found = await cards(page);
        const where = `${skin || 'classic'}/${width}`;
        assert.equal(found.length, 5);
        for (const card of found) {
          const name = `${where} ${card.id}`;
          assert.ok(card.height <= 104, `${name}: at most 104 high, is ${card.height}`);
          assert.ok(Math.abs(card.height - found[0].height) < 0.6, `${name}: as high as the first card (${card.height}, ${found[0].height})`);
          assert.ok(card.subHeight <= 18.5, `${name}: the caption is one line (${card.subHeight})`);
          assert.ok(card.gapBelow <= 14, `${name}: no empty band under the caption (${card.gapBelow})`);
          assert.ok(['none', ''].includes(card.clamp || ''), `${name}: no line clamp, WebKit writes … with it`);
          for (const part of card.parts) {
            assert.equal(part.overflow, 'clip', `${name}: 「${part.text}」 never ends in …`);
            if (part.shown) assert.ok(part.whole, `${name}: 「${part.text}」 is shown whole or not at all`);
            // 1333 是最小窗口，那里允许少一段。
            if (width !== 1333) assert.ok(part.shown, `${name}: 「${part.text}」 is visible`);
          }
          if (card.parts.length) assert.ok(card.parts[0].shown, `${name}: the first item is always visible`);
        }
      }
    }

    // 放不下的整段藏起来，窗口拉宽又回来。
    const long = () => page.locator('#statPaymentSub .meta-bit').evaluateAll(bits => bits.map(bit => getComputedStyle(bit).opacity).join());
    await page.setViewportSize({ width:1333, height:1022 });
    await page.evaluate(() => { document.getElementById('statPaymentSub').innerHTML = statSubHtml(['超 30 天 6 笔', '历史累计 12 笔']); fitStatSubs(); });
    await h.endsOn(long, '1,0');
    await page.setViewportSize({ width:1600, height:1022 });
    await h.endsOn(long, '1,1');

    // ---- 3. 业绩目标 ----
    await page.setViewportSize({ width:1600, height:1022 });
    const target = goal => page.evaluate(([month, goal]) => {
      state.performanceTargets = { [month]:goal };
      renderStats();
      return { text:document.getElementById('statTargetSub').textContent, title:document.getElementById('statTargetSub').title };
    }, [month, goal]);
    assert.equal((await target(10000)).text, '还差 $1,999 · 已完成 $8,001');
    assert.equal((await target(8001)).text, '刚好完成 · 已完成 $8,001');
    assert.equal((await target(8001.4)).text, '还差 $1 · 已完成 $8,001', 'never 还差 $0');
    assert.equal((await target(5000)).text, '超出 $3,001 · 已完成 $8,001');
    // 标题写着「沿用 6 月」时卡片上没有目标金额，写在小字里。
    await page.evaluate(month => setTargetCarried(month, '2026-06'), month);
    assert.equal((await target(10000)).text, '还差 $1,999 · 目标 $10,000');
    const row = await page.evaluate(() => {
      const [rate, bar, sub] = ['#statTargetRate', '#targetStat .kpi-bar', '#statTargetSub'].map(s => document.querySelector(s).getBoundingClientRect());
      return { visible:sub.height > 0 && bar.width > 40, sameRow:bar.top > rate.top && bar.bottom < rate.bottom, after:bar.left >= rate.right };
    });
    assert.deepEqual(row, { visible:true, sameRow:true, after:true });

    // ---- 4. 待办种类 ----
    const kinds = await page.evaluate(() => {
      const items = Object.entries({ payment:3, follow:1, ship:2, tracking:1, logisticsIssue:1 }).flatMap(([type, n]) => Array.from({ length:n }, () => ({ type })));
      return { top:taskTypeBreakdown(items, { top:2 }), all:taskTypeBreakdown(items), two:taskTypeBreakdown(items.filter(i => ['payment', 'ship'].includes(i.type)), { top:2 }) };
    });
    assert.deepEqual(kinds.top, ['物流异常 1', '收款 3', '其他 4']);
    assert.deepEqual(kinds.all, ['收款 3', '跟进 1', '最晚发货日 2', '补运单号 1', '物流异常 1']);
    assert.deepEqual(kinds.two, ['收款 3', '最晚发货日 2'], 'two kinds are both named');

    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
    console.log('Dashboard number cards passed: at most 104 high in both styles at 4 widths, one-line captions without …, the target card says how much is missing, many kinds of to-dos are summed up.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exit(1); });
