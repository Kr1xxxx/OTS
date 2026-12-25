#!/usr/bin/env node
// 新的一个月没填业绩目标：沿用之前最近一个有记录的月份，写进这个月并存下来。
// - 已经有的不动；特意清掉的（存 0）不沿用；以前空着的月份不补；没读到数据库时不写；
// - 工作台目标卡写「业绩目标 · 沿用 11 月」，自己存过、清过以后就没有这几个字，撤销了又回来；
// - 软件开着过月底也一样。
const assert = require('node:assert/strict');
const { launchBrowser, h } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

(async () => {
  const browser = await launchBrowser();
  const errors = [];
  // 一次打开：targets 是库里的目标，回到页面和它最后存下的目标。
  const open = async (targets, { at = '2026-12-03T10:00:00', broken = false } = {}) => {
    const context = await browser.newContext({ viewport:{ width:1440, height:920 }, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
    const page = await context.newPage();
    const db = { data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true, performanceTargets:targets }, revision:1, saves:0 };
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
      if (pathname === '/api/data') return broken ? route.fulfill({ status:500, json:{ ok:false, message:'读不出来' } }) : route.fulfill({ json:{ app:'trade-order-system', revision:db.revision, data:db.data } });
      if (pathname === '/api/save') {
        const { state } = route.request().postDataJSON();
        db.data = state.data || state;
        db.saves += 1;
        db.revision += 1;
        return route.fulfill({ json:{ ok:true, revision:db.revision } });
      }
      return route.fulfill({ json:{ ok:true } });
    });
    const clock = text => page.clock.setFixedTime(new Date(`${text}+08:00`));
    await clock(at);
    const load = async () => {
      await page.goto('http://127.0.0.1:47999/trade-order-system.html#dashboard');
      await page.waitForFunction(broken => broken ? macStorageMode === 'load-failed' : macStorageMode === 'ready' && appFirstLoadDrawn, broken);
    };
    await load();
    return { page, context, db, clock, load,
      targets:() => page.evaluate(() => state.performanceTargets || {}),
      label:() => page.locator('#statTargetLabel').innerText(),
      flush:() => page.evaluate(() => window.flushPendingSave()) };
  };
  try {
    // 沿用最近一个有记录的月份；以前空着的十月不补；存进数据库；再打开不再写。
    {
      const lab = await open({ '2026-08':10000, '2026-09':20000, '2026-11':30000 });
      const { page, db } = lab;
      const carried = { '2026-08':10000, '2026-09':20000, '2026-11':30000, '2026-12':30000 };
      assert.deepEqual(await lab.targets(), carried);
      assert.equal(await lab.label(), '业绩目标 · 沿用 11 月');
      assert.equal(await page.locator('#statTargetLabel').getAttribute('title'), '12 月目标 $30,000');
      await lab.flush();
      assert.deepEqual(db.data.performanceTargets, carried);
      const saves = db.saves;
      await lab.load();
      await lab.flush();
      assert.equal(db.saves, saves, 'opening again writes nothing');
      assert.equal(await lab.label(), '业绩目标 · 沿用 11 月');

      // 自己存一次：小字换回金额；撤销又是沿用的。
      const save = async (amount, message) => {
        await page.evaluate(() => setPage('targets'));
        await page.locator('#targetAmountInput').fill(amount);
        await page.locator('#targetAmountInput').press('Enter');
        await h.waitToast(page, message);
        await page.evaluate(() => setPage('dashboard'));
      };
      await save('35000', '目标已设为 $35,000');
      assert.equal(await lab.label(), '12 月目标 $35,000');
      await h.clickUndo(page, '目标已设为 $35,000');
      await h.endsOn(lab.label, '业绩目标 · 沿用 11 月');
      assert.deepEqual(await lab.targets(), carried);
      await h.clearToasts(page);
      await save('35000', '目标已设为 $35,000');
      await h.clearToasts(page);

      // 清掉：存 0，重新打开也不再沿用回来；撤销回到原来的数。
      const clear = async () => {
        await page.evaluate(() => setPage('targets'));
        await page.locator('#clearTargetBtn').click();
        await page.waitForFunction(() => document.getElementById('confirmModal').contains(document.activeElement));
        await page.locator('#confirmOkBtn').click();
        await h.waitToast(page, '的目标已清除');
      };
      await clear();
      assert.equal((await lab.targets())['2026-12'], 0);
      await h.clickUndo(page, '的目标已清除');
      await h.endsOn(async () => (await lab.targets())['2026-12'], 35000);
      await h.clearToasts(page);
      await clear();
      await lab.flush();
      await lab.load();
      assert.equal((await lab.targets())['2026-12'], 0);
      assert.equal(await lab.label(), '业绩目标');
      // 最近一个有记录的是清掉的：下个月也不沿用。
      await lab.clock('2027-01-01T00:01:00');
      await page.evaluate(() => { checkTaskDayRollover(); });
      assert.equal('2027-01' in await lab.targets(), false);
      await lab.context.close();
    }
    // 几种不该写的一起看：这个月已经有、还没设过目标、只有以后的月份、数据库没读出来。
    await Promise.all([
      [{ '2026-11':30000, '2026-12':40000 }], [{}], [{ '2027-02':50000 }], [{ '2026-11':30000 }, { broken:true }]
    ].map(async ([targets, options]) => {
      const lab = await open(targets, options);
      if (!options) assert.deepEqual(await lab.targets(), targets);
      else assert.equal((await lab.targets())['2026-12'], undefined, 'read-only: nothing is written');
      assert.doesNotMatch(await lab.label(), /沿用/);
      assert.equal(lab.db.saves, 0);
      await lab.context.close();
    }));
    // 软件开着过月底：换到新月份就沿用，存下来。
    {
      const lab = await open({ '2026-12':30000 }, { at:'2026-12-31T23:58:00' });
      assert.equal(await lab.label(), '12 月目标 $30,000');
      await lab.clock('2027-01-01T00:01:00');
      await lab.page.evaluate(() => { checkTaskDayRollover(); });
      assert.deepEqual(await lab.targets(), { '2026-12':30000, '2027-01':30000 });
      assert.match(await lab.label(), /^业绩目标 · 沿用 .*12 月$/);
      await lab.flush();
      assert.deepEqual(lab.db.data.performanceTargets, { '2026-12':30000, '2027-01':30000 });
      await lab.context.close();
    }
    assert.deepEqual(errors, []);
    console.log('Carried performance target UI test passed.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
