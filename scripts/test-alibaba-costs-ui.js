#!/usr/bin/env node
// 数据与目标 › 阿里费用：按月平分的算法、四张数字卡、摊到每个月的表、广告费格子直接填、记一笔 / 改 / 删 / 撤销、年份切换、导出。
// 接口用真的存储模块（内存里的 SQLite）接住，页面看到的就是服务端会回的。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createAlibabaCostStore } = require('../mac-app/alibaba-cost-store');
const { html } = require('./helpers/page-source');

// 页面的「今天」。存储模块拒收真实日期以后的月份，所以这一天要早于跑测试的日子（真实日期只会更晚）。
const now = new Date('2026-11-20T10:00:00+08:00');

async function capture(page, name) {
  if (!process.env.UI_SCREENSHOT) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path:`${process.env.UI_SCREENSHOT}.${name}.png` });
}

(async () => {
  const browser = await chromium.launch({ headless:true });
  const errors = [];
  try {
    const store = createAlibabaCostStore(new DatabaseSync(':memory:'));
    store.save({ item:{ kind:'base', name:'出口通', amount:29800, startsOn:'2025-03-15', endsOn:'2026-03-14' } });
    store.save({ item:{ kind:'base', name:'出口通', amount:29800, startsOn:'2026-03-15', endsOn:'2027-03-14' } });
    store.save({ item:{ kind:'top', name:'human hair wigs', amount:36000, startsOn:'2026-06-01', endsOn:'2027-05-31', paidOn:'2026-05-26' } });
    store.setAd({ month:'2026-01', amount:6200 });
    store.setAd({ month:'2026-10', amount:9500 });
    const exported = [];
    const context = await browser.newContext({ viewport:{ width:1440, height:1000 }, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
    const page = await context.newPage();
    await page.clock.setFixedTime(now);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
      if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
      if (pathname === '/api/export-file') { exported.push(request.postDataJSON()); return route.fulfill({ json:{ ok:true, name:request.postDataJSON().name } }); }
      if (pathname.startsWith('/api/alibaba-costs')) {
        const body = request.method() === 'POST' ? request.postDataJSON() : null;
        try {
          const result = pathname === '/api/alibaba-costs' ? store.list()
            : pathname.endsWith('/save') ? store.save(body) : pathname.endsWith('/delete') ? store.remove(body) : store.setAd(body);
          return route.fulfill({ json:result });
        } catch (error) {
          return route.fulfill({ status:error.status || 500, json:{ ok:false, message:error.message } });
        }
      }
      return route.fulfill({ json:{ ok:true } });
    });
    await page.goto('http://127.0.0.1:47999/trade-order-system.html#dashboard');
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);

    // 按月平分：开始那月算整月，开始日不是 1 号时结束那月不算；零头进最后一个月，加起来正好是原价。
    const spread = await page.evaluate(() => [
      alibabaSpread({ amount:29800, startsOn:'2026-03-15', endsOn:'2027-03-14' }),
      alibabaSpread({ amount:36000, startsOn:'2026-06-01', endsOn:'2027-05-31' }),
      alibabaSpread({ amount:100, startsOn:'2026-01-01', endsOn:'2026-12-31' }),
      alibabaSpread({ amount:50, startsOn:'2026-05-15', endsOn:'2026-05-20' }),
      alibabaSpread({ amount:50, startsOn:'2026-05-15', endsOn:'2026-06-14' }),
      alibabaSpread({ amount:0.3, startsOn:'2026-01-01', endsOn:'2030-12-31' }),
      [alibabaEndAfter('2026-03-15', 12), alibabaEndAfter('2026-01-01', 12), alibabaEndAfter('2026-03-15', 6), alibabaEndAfter('2024-02-29', 12), alibabaEndAfter('2026-11-20', 3)]
    ]);
    assert.deepEqual(Object.keys(spread[0]), ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02']);
    assert.deepEqual(Object.values(spread[0]), [...Array(11).fill(248333), 248337]);
    assert.deepEqual(Object.values(spread[1]), Array(12).fill(300000));
    assert.deepEqual([Object.keys(spread[2]).length, spread[2]['2026-01'], spread[2]['2026-12']], [12, 833, 837]);
    assert.deepEqual(spread[3], { '2026-05':5000 });
    assert.deepEqual(spread[4], { '2026-05':5000 }, 'the 15th to the 14th of the next month is one month');
    assert.equal(Object.values(spread[5]).reduce((a, b) => a + b, 0), 30, 'cents add up even when a month gets nothing');
    assert.ok(Object.values(spread[5]).every(cents => cents >= 0));
    assert.deepEqual(spread[6], ['2027-03-14', '2026-12-31', '2026-09-14', '2025-02-28', '2027-02-19']);

    // 入口：数据与目标的第四个标签，侧栏「数据与目标」亮着。
    await page.locator('.nav-item[data-page="amount"]').click();
    await page.locator('#page-amount .insights-tabs [data-page="alibaba"]').click();
    await page.locator('#alibabaTable .ali-table').waitFor();
    assert.equal(new URL(page.url()).hash, '#alibaba');
    assert.equal(await page.locator('.page-title').innerText(), '数据与目标');
    assert.ok(await page.locator('.nav-item[data-nav-group="insights"]').evaluate(el => el.classList.contains('active')));
    assert.ok(await page.locator('#page-alibaba .insights-tabs [data-page="alibaba"]').evaluate(el => el.classList.contains('active')));
    for (const id of ['page-amount', 'page-analysis', 'page-targets']) assert.equal(await page.locator(`#${id} .insights-tabs [data-page="alibaba"]`).count(), 1, id);

    const stats = () => page.locator('#alibabaStats .ali-stat').allInnerTexts();
    await page.waitForFunction(() => /66,500/.test(document.getElementById('alibabaStats').textContent));
    const shown = (await stats()).map(text => text.replace(/\s+/g, ' ').trim());
    assert.deepEqual(shown, [
      '今年合计 ¥66,500 1–12 月 · 含 12 月已摊的年费',
      '本月 11 月 ¥5,483 年费 ¥5,483 · 广告 ¥0',
      '每月平均 ¥5,553 1–10 月，整月才算',
      '年费还没摊完 ¥25,450 摊到以后月份 · 最后到 2027 年 5 月'
    ]);
    assert.equal(await page.locator('#alibabaYearTitle').innerText(), '2026 年');
    // 表：三笔年费各一行（去年的出口通摊到 1、2 月），广告费一行，合计一行。
    const rowText = index => page.locator('#alibabaTable tbody tr').nth(index).innerText().then(text => text.replace(/\s+/g, ' ').trim());
    assert.match(await rowText(0), /^基础会员 · 出口通 2025\.03\.15 – 2026\.03\.14 · ¥29,800 ¥2,483 ¥2,483 ¥4,967$/);
    assert.equal(await page.locator('#alibabaTable tbody tr').nth(1).locator('td.on').count(), 10);
    assert.equal(await page.locator('#alibabaTable tbody tr').nth(1).locator('td.on.s').count(), 1);
    assert.equal(await page.locator('#alibabaTable tbody tr').nth(2).locator('td.on.e').count(), 1, 'the band ends in December inside this year');
    const foot = () => page.locator('#alibabaTable tfoot tr').innerText().then(text => text.replace(/\s+/g, ' ').trim());
    assert.equal(await foot(), '合计 ¥8,683 ¥2,483 ¥2,483 ¥2,483 ¥2,483 ¥5,483 ¥5,483 ¥5,483 ¥5,483 ¥14,983 ¥5,483 ¥5,483 ¥66,500');
    assert.equal(await page.locator('#alibabaChart .ali-col').count(), 12);
    assert.match(await page.locator('#alibabaChart .ali-col').nth(9).getAttribute('aria-label'), /^10 月 ¥14,983：基础会员 ¥2,483、顶级展位 ¥3,000、广告费 ¥9,500$/);
    assert.equal(await page.locator('[data-ali-ad="2026-12"]').count(), 0, 'December has not come yet');
    await capture(page, 'page');

    // 广告费格子：点开填数回车存；Esc 不存；清空 = 删这个月。
    await page.locator('[data-ali-ad="2026-11"]').click();
    const input = page.locator('[data-ali-ad-input="2026-11"]');
    await input.waitFor();
    assert.ok(await input.evaluate(el => document.activeElement === el));
    await capture(page, 'ad-edit');
    // 填到一半时别处重画了页面（保存、同步都会）：格子还开着，打的字还在，没有存半截数。
    await input.fill('31');
    await page.evaluate(() => render());
    assert.equal(await page.locator('[data-ali-ad-input="2026-11"]').inputValue(), '31');
    assert.ok(await page.locator('[data-ali-ad-input="2026-11"]').evaluate(el => document.activeElement === el));
    assert.equal(store.list().ads['2026-11'], undefined);
    await input.fill('3,100');
    await input.press('Enter');
    await page.locator('[data-ali-ad="2026-11"]', { hasText:'¥3,100' }).waitFor();
    assert.equal(store.list().ads['2026-11'], 3100);
    assert.match(await foot(), /¥8,583 ¥5,483 ¥69,600$/);
    await page.locator('[data-ali-ad="2026-10"]').click();
    await page.locator('[data-ali-ad-input="2026-10"]').fill('1');
    await page.locator('[data-ali-ad-input="2026-10"]').press('Escape');
    await page.locator('[data-ali-ad="2026-10"]', { hasText:'¥9,500' }).waitFor();
    assert.equal(store.list().ads['2026-10'], 9500);
    await page.locator('[data-ali-ad="2026-10"]').click();
    await page.locator('[data-ali-ad-input="2026-10"]').fill('');
    await page.locator('[data-ali-ad-input="2026-10"]').press('Enter');
    await page.locator('[data-ali-ad="2026-10"].empty').waitFor();
    assert.equal(store.list().ads['2026-10'], undefined);

    // 记一笔顶级展位：开始日改了，结束日跟着保持一年；下面写出摊到哪几个月。
    await page.locator('#alibabaAddBtn').click();
    const modal = page.locator('#alibabaCostModal');
    await modal.locator('#alibabaCostName').waitFor({ state:'visible' });
    assert.equal(await modal.locator('#alibabaCostEnd').inputValue(), '2027-11-19');
    await modal.locator('[data-ali-kind] [data-value="top"]').click();
    await modal.locator('#alibabaCostName').fill('eyelash extensions');
    await modal.locator('#alibabaCostAmount').fill('24000');
    await modal.locator('#alibabaCostStart').click();
    await modal.locator('#alibabaCostStart').fill('2026-09-10');
    await modal.locator('#alibabaCostName').click();
    assert.equal(await modal.locator('#alibabaCostEnd').inputValue(), '2027-09-09');
    assert.match(await modal.locator('#alibabaCostPreview').innerText(), /按月平分到 12 个月（2026 年 9 月起）：每月 ¥2,000/);
    assert.equal(await modal.locator('[data-ali-length] .subs-opt.on').innerText(), '一年');
    assert.deepEqual(await page.evaluate(() => otsUnsavedForms()), ['阿里费用'], 'an unsaved entry stops quitting');
    await capture(page, 'editor');
    await modal.locator('#alibabaCostSave').click();
    await modal.waitFor({ state:'hidden' });
    const added = store.list().items.find(item => item.name === 'eyelash extensions');
    assert.deepEqual([added.kind, added.amount, added.startsOn, added.endsOn], ['top', 24000, '2026-09-10', '2027-09-09']);
    await page.locator('#alibabaTable [data-ali-edit]', { hasText:'eyelash extensions' }).waitFor();
    assert.equal(await page.locator('#alibabaTable tbody tr', { hasText:'eyelash extensions' }).locator('td.on').count(), 4);

    // 改：点名字打开，改金额保存。
    await page.locator('#alibabaTable [data-ali-edit]', { hasText:'eyelash extensions' }).click();
    await modal.locator('#alibabaCostAmount').waitFor({ state:'visible' });
    assert.equal(await page.locator('#alibabaCostTitle').innerText(), '改一笔阿里费用');
    assert.equal(await modal.locator('[data-ali-kind] [data-value="ad"]').isVisible(), false, 'a yearly fee cannot turn into an ad month');
    await modal.locator('#alibabaCostAmount').fill('12000');
    await modal.locator('#alibabaCostSave').click();
    await modal.waitFor({ state:'hidden' });
    assert.equal(store.list().items.find(item => item.id === added.id).amount, 12000);

    // 删：删掉后 6 秒内能撤销，回来的是同一笔。
    await page.locator('#alibabaTable [data-ali-edit]', { hasText:'eyelash extensions' }).click();
    await modal.locator('#alibabaCostDelete').click();
    await modal.waitFor({ state:'hidden' });
    assert.equal(store.list().items.some(item => item.id === added.id), false);
    await page.locator('#toast .toast-undo').last().click();
    await page.locator('#alibabaTable [data-ali-edit]', { hasText:'eyelash extensions' }).waitFor();
    assert.equal(store.list().items.find(item => item.id === added.id).amount, 12000);

    // 必填：没名字不存，标出那一栏。
    await page.locator('#alibabaAddBtn').click();
    await modal.locator('#alibabaCostAmount').fill('100');
    await modal.locator('#alibabaCostSave').click();
    assert.equal(await page.locator('#alibabaCostError').innerText(), '请填写名称');
    await page.evaluate(() => closeAlibabaCostEditor());

    // 弹窗里也能记广告费：默认这个月，带出已经填的数。
    await page.locator('#alibabaAddBtn').click();
    await modal.locator('[data-ali-kind] [data-value="ad"]').click();
    assert.equal(await modal.locator('#alibabaCostName').isVisible(), false);
    assert.equal(await modal.locator('#alibabaAdMonth').inputValue(), '2026-11');
    assert.equal(await modal.locator('#alibabaAdAmount').inputValue(), '3100');
    await modal.locator('#alibabaAdAmount').fill('3300');
    await capture(page, 'editor-ad');
    await modal.locator('#alibabaCostSave').click();
    await modal.waitFor({ state:'hidden' });
    assert.equal(store.list().ads['2026-11'], 3300);

    // 年份：往前看到去年的出口通从 3 月摊起；往后最多到最后一笔摊完的那年。
    await page.locator('#alibabaPrevYear').click();
    assert.equal(await page.locator('#alibabaYearTitle').innerText(), '2025 年');
    assert.equal(await page.locator('#alibabaTable tbody tr').first().locator('td.on').count(), 10);
    assert.equal(await page.locator('#alibabaPrevYear').isDisabled(), true);
    await page.locator('#alibabaNextYear').click();
    await page.locator('#alibabaNextYear').click();
    assert.equal(await page.locator('#alibabaYearTitle').innerText(), '2027 年');
    assert.equal(await page.locator('#alibabaNextYear').isDisabled(), true);
    assert.match((await stats())[1].replace(/\s+/g, ' '), /最高的月份/);
    await page.locator('#alibabaPrevYear').click();

    // 导出：月份一行的 CSV（带 BOM），Excel 能直接打开。
    await page.locator('#alibabaExportBtn').click();
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('已导出'));
    assert.equal(exported.at(-1).name, '阿里费用-2026.csv');
    const lines = exported.at(-1).text.replace(/^\ufeff/, '').trim().split('\r\n');
    assert.equal(lines[0], '月份,基础会员,顶级展位,广告费,合计');
    assert.equal(lines[11], '2026-11,2483.33,4000.00,3300.00,9783.33');
    assert.ok(exported.at(-1).text.startsWith('﻿'));

    assert.deepEqual(errors, []);
    console.log('Alibaba costs UI test passed: monthly split, tab and nav, four cards, spread table, ad cells, add/edit/delete/undo, years, export.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(`Alibaba costs UI test failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
