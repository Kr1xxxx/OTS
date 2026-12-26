#!/usr/bin/env node
// 费用 › 平台费用 / 公司成本：按月平分和每月固定的算法、侧栏二级菜单、四张数字卡、每个月多少的表（柱子在表头上，
// 每月合计在第一行，同类两笔以上带小计、能收起，每笔一行起止；公司成本带占全部和底下的平台费用、全部开支）、按月填的格子、
// 记一笔 / 改 / 删 / 撤销、年份切换、导出。
// 接口用真的存储模块（内存里的 SQLite）接住，页面看到的就是服务端会回的。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createCostStore } = require('../mac-app/cost-store');
const { html } = require('./helpers/page-source');

// 页面的「今天」。存储模块拒收真实日期以后的月份，所以这一天要早于跑测试的日子（真实日期只会更晚）。
const now = new Date('2026-11-20T10:00:00+08:00');
const squash = text => text.replace(/\s+/g, ' ').trim();

async function capture(page, name) {
  if (!process.env.UI_SCREENSHOT) return;
  if (process.env.UI_DARK) await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.waitForTimeout(400);
  await page.screenshot({ path:`${process.env.UI_SCREENSHOT}.${name}.png`, fullPage:Boolean(process.env.UI_FULL) });
}

(async () => {
  const browser = await chromium.launch({ headless:true });
  const errors = [];
  try {
    const store = createCostStore(new DatabaseSync(':memory:'));
    const platform = item => store.save({ book:'platform', item });
    const company = item => store.save({ book:'company', item });
    platform({ kind:'base', name:'出口通', amount:29800, startsOn:'2025-03-15', endsOn:'2026-03-14' });
    platform({ kind:'base', name:'出口通', amount:29800, startsOn:'2026-03-15', endsOn:'2027-03-14' });
    platform({ kind:'top', name:'human hair wigs', amount:36000, startsOn:'2026-06-01', endsOn:'2027-05-31', paidOn:'2026-05-26' });
    store.setMonth({ book:'platform', kind:'ad', month:'2026-01', amount:6200 });
    store.setMonth({ book:'platform', kind:'ad', month:'2026-10', amount:9500 });
    company({ kind:'salary', per:'month', name:'业务 2 人', amount:16000, startsOn:'2026-01-01', endsOn:'2026-12-31' });
    company({ kind:'rent', per:'total', name:'办公室', amount:24000, startsOn:'2026-07-01', endsOn:'2027-06-30' });
    store.setMonth({ book:'company', kind:'utility', month:'2026-11', amount:820 });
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
      if (pathname.startsWith('/api/costs')) {
        const body = request.method() === 'POST' ? request.postDataJSON() : null;
        try {
          const result = pathname === '/api/costs' ? store.list()
            : pathname.endsWith('/save') ? store.save(body) : pathname.endsWith('/save-many') ? store.saveMany(body) : pathname.endsWith('/delete') ? store.remove(body) : store.setMonth(body);
          return route.fulfill({ json:result });
        } catch (error) {
          return route.fulfill({ status:error.status || 500, json:{ ...error.publicDetails, ok:false, message:error.message } });
        }
      }
      return route.fulfill({ json:{ ok:true } });
    });
    await page.goto('http://127.0.0.1:47999/trade-order-system.html#dashboard');
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);

    // 按月平分：开始那月算整月，开始日不是 1 号时结束那月不算；零头进最后一个月，加起来正好是原价。每月固定：每个月都是这个数。
    const spread = await page.evaluate(() => [
      costSpread({ amount:29800, startsOn:'2026-03-15', endsOn:'2027-03-14' }),
      costSpread({ amount:36000, startsOn:'2026-06-01', endsOn:'2027-05-31' }),
      costSpread({ amount:100, startsOn:'2026-01-01', endsOn:'2026-12-31' }),
      costSpread({ amount:50, startsOn:'2026-05-15', endsOn:'2026-05-20' }),
      costSpread({ amount:50, startsOn:'2026-05-15', endsOn:'2026-06-14' }),
      costSpread({ amount:0.3, startsOn:'2026-01-01', endsOn:'2030-12-31' }),
      [costEndAfter('2026-03-15', 12), costEndAfter('2026-01-01', 12), costEndAfter('2026-03-15', 6), costEndAfter('2024-02-29', 12), costEndAfter('2026-11-20', 3)],
      costSpread({ amount:5000.5, per:'month', startsOn:'2026-11-01', endsOn:'2027-01-31' }),
      costSpread({ amount:5000, per:'month', startsOn:'2026-11-15', endsOn:'2027-02-14' }),
      costSpread({ amount:8000, per:'month', startsOn:'2026-03-15', endsOn:'2026-12-31' }),
      costSpread({ amount:1000, startsOn:'2026-03-15', endsOn:'2027-03-15' }),
      costSpread({ amount:1200, startsOn:'2026-01-01', endsOn:'2027-01-01' }),
      costSpread({ amount:100, startsOn:'2026-01-31', endsOn:'2026-02-28' }),
      [costSpread({ amount:100, per:'month', startsOn:'2026-11-15', endsOn:'' }, '2027-12'), costSpread({ amount:100, per:'month', startsOn:'2026-11-15', endsOn:'' }),
        costSpread({ amount:100, per:'month', startsOn:'2026-11-15', endsOn:'' }, '2026-10'), costSpread({ amount:100, startsOn:'2026-11-15', endsOn:'' }, '2027-12')]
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
    assert.deepEqual(spread[7], { '2026-11':500050, '2026-12':500050, '2027-01':500050 }, 'fixed monthly: the same amount every month');
    assert.deepEqual(Object.keys(spread[8]), ['2026-11', '2026-12', '2027-01'], 'fixed monthly counts months the same way');
    // 结束那个月过了开始那天才再算一份：月中开始、做到年底的，12 月不能漏；正好一年（同一天结束）还是 12 份。
    assert.deepEqual(Object.keys(spread[9]), ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'], 'mid-month start to the year end keeps December');
    assert.equal(Object.keys(spread[10]).length, 12, 'the 15th to the 15th a year later is twelve months');
    assert.deepEqual([Object.keys(spread[11]).length, Object.keys(spread[11]).pop()], [12, '2026-12'], 'the 1st to the 1st a year later is twelve months');
    assert.deepEqual(spread[12], { '2026-01':10000 }, 'one month from the 31st ends on the last day of February');
    // 每月固定不填结束日：从开始那个月起每月一份，算到给的那个月为止（含）；年费没有结束日什么都不算。
    assert.deepEqual([Object.keys(spread[13][0]).length, Object.keys(spread[13][0])[0], Object.keys(spread[13][0]).pop(), spread[13][0]['2027-06']], [14, '2026-11', '2027-12', 10000]);
    assert.deepEqual(spread[13].slice(1), [{}, {}, {}]);

    // 入口：侧栏一级「费用」（在数据与目标和续费之间），点它进平台费用，二级菜单两项；「数据与目标」只剩三项，不亮。
    assert.equal(await page.locator('#navCosts').evaluate(el => el.classList.contains('open')), false, 'closed outside 费用');
    assert.deepEqual(await page.locator('.sidebar .nav-item[data-nav-group]').evaluateAll(list => list.map(el => el.dataset.navGroup)), ['insights', 'costs', 'subs']);
    await page.locator('.nav-item[data-page="amount"]').click();
    await page.waitForFunction(() => document.getElementById('navInsights').classList.contains('open'));
    assert.deepEqual(await page.locator('#navInsights .nav-sub-item').allInnerTexts(), ['金额统计', '经营分析', '业绩目标']);
    assert.equal(await page.locator('#navCosts').evaluate(el => el.classList.contains('open')), false);
    await page.locator('.nav-item[data-nav-group="costs"]').click();
    const root = page.locator('.cost-page[data-cost-book="platform"]');
    await root.locator('.cost-table').waitFor();
    assert.equal(new URL(page.url()).hash, '#platform');
    assert.equal(await page.locator('.page-title').innerText(), '平台费用');
    assert.deepEqual(await page.locator('#navCosts .nav-sub-item').allInnerTexts(), ['平台费用', '公司成本']);
    assert.ok(await page.locator('.nav-item[data-nav-group="costs"]').evaluate(el => el.classList.contains('active')));
    assert.equal(await page.locator('.nav-item[data-nav-group="insights"]').evaluate(el => el.classList.contains('active')), false);
    assert.equal(await page.locator('#navInsights').evaluate(el => el.classList.contains('open')), false);
    assert.ok(await page.locator('#navCosts [data-page="platform"]').evaluate(el => el.classList.contains('active')));
    assert.ok(await page.locator('#navCosts').evaluate(el => el.classList.contains('open')));
    assert.ok(await page.locator('#page-platform .insights-tabs [data-page="platform"]').evaluate(el => el.classList.contains('active')));
    assert.equal(await page.locator('#page-platform .insights-tabs').isVisible(), false, 'wide windows go through the sub-menu, no tabs on top');

    const stats = scope => scope.locator('.cost-stat').allInnerTexts().then(list => list.map(squash));
    await page.waitForFunction(() => /66,500/.test(document.querySelector('[data-cost-book="platform"] .cost-stats').textContent));
    assert.deepEqual(await stats(root), [
      '今年合计 ¥66,500 1–12 月 · 含 12 月已按月平分的年费',
      '本月 11 月 ¥5,483 年费 ¥5,483 · 广告 ¥0',
      '每月平均 ¥5,553 1–10 月，整月才算',
      '以后月份的年费 ¥25,450 按月平分到以后的月份 · 最后到 2027 年 5 月'
    ]);
    assert.equal(await root.locator('.cost-year-title').innerText(), '2026年');
    // 表：表头上面一排叠色柱；第一行每月合计；基础会员两笔，先一行小计再缩进列两笔（名称不带类别）；顶级展位只有一笔，照旧一行；广告费一行。
    // 每笔一行小字：年费写真实起止日和总额。
    const rows = scope => scope.locator('.cost-table tbody tr');
    const rowText = (scope, index) => rows(scope).nth(index).innerText().then(squash);
    const totals = scope => scope.locator('.cost-table tr.cost-total').innerText().then(squash);
    assert.equal(await totals(root), '每月合计 ¥8,683 ¥2,483 ¥2,483 ¥2,483 ¥2,483 ¥5,483 ¥5,483 ¥5,483 ¥5,483 ¥14,983 ¥5,483 ¥5,483 ¥66,500');
    assert.equal(await rowText(root, 1), `基础会员 2 笔 ${Array(12).fill('¥2,483').join(' ')} ¥29,800`);
    assert.equal(await rows(root).nth(1).locator('[data-cost-fold="base"]').getAttribute('aria-expanded'), 'true');
    assert.equal(await rowText(root, 2), '出口通 2025-03-15 至 2026-03-14 · 总额 ¥29,800 ¥2,483 ¥2,483 ¥4,967');
    assert.equal(await rows(root).nth(2).locator('td.on.s').count(), 0, 'started last year: no rounded start in this year');
    assert.equal(await rows(root).nth(2).locator('td.on.e').count(), 1);
    assert.equal(await rows(root).nth(3).locator('td.on').count(), 10);
    assert.equal(await rows(root).nth(3).locator('td.on.s').count(), 1);
    assert.equal(await rows(root).nth(3).locator('td.on.e').count(), 0, 'goes on into next year: no rounded end');
    assert.equal(await rows(root).nth(3).locator('td.on').first().getAttribute('title'), '基础会员 · 出口通 · 2026 年 3 月：¥2,483（第 1 / 12 个月）');
    assert.equal(await rows(root).nth(3).locator('[data-cost-edit]').getAttribute('title'), '基础会员 · 出口通\n2026-03-15 至 2027-03-14\n2026 年 3 月 – 2027 年 2 月 · 12 个月\n每月 ¥2,483 · 总额 ¥29,800');
    assert.match(await rowText(root, 4), /^顶级展位 · human hair wigs 2026-06-01 至 2027-05-31 · 总额 ¥36,000 /);
    assert.equal(await rows(root).nth(4).getAttribute('class'), 'cost-single');
    assert.equal(await rowText(root, 5), `广告费 · 直通车 ¥6,200 ${Array(8).fill('—').join(' ')} ¥9,500 — ¥15,700`, 'no second line under the month rows');
    assert.match(await rows(root).nth(5).locator('.cost-name').getAttribute('title'), /^每月的直通车消耗/);
    // 柱子在表头里，12 根；柱顶不写数，没有图例和单独的图。
    assert.equal(await root.locator('.cost-table thead .cost-stack').count(), 12);
    assert.equal(await root.locator('.cost-stack').nth(9).getAttribute('aria-label'), '10 月 ¥14,983：基础会员 ¥2,483、顶级展位 ¥3,000、广告费 ¥9,500');
    assert.equal(squash(await root.locator('.cost-corner').innerText()), '每个月多少 最高 10 月 ¥14,983');
    assert.equal(await root.locator('.cost-panel').count(), 1, 'one panel: the bars sit on the table');
    // 收起基础会员：两笔不见了，小计还在；刷新后还记得；再点展开。
    await root.locator('[data-cost-fold="base"]').click();
    await root.locator('[data-cost-fold="base"][aria-expanded="false"]').waitFor();
    assert.equal(await root.locator('tr.cost-sub').count(), 0);
    assert.ok(await root.locator('[data-cost-fold="base"]').evaluate(el => document.activeElement === el), 'focus stays on the fold button');
    await page.reload();
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    await root.locator('[data-cost-fold="base"]').waitFor();
    assert.equal(await root.locator('[data-cost-fold="base"]').getAttribute('aria-expanded'), 'false', 'folded categories are remembered');
    assert.equal(await root.locator('tr.cost-sub').count(), 0);
    await root.locator('[data-cost-fold="base"]').click();
    await root.locator('tr.cost-sub').nth(1).waitFor();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('ots-cost-fold-v1'))), {});
    assert.equal(await root.locator('[data-cost-month="ad|2026-12"]').count(), 0, 'December has not come yet');
    await capture(page, 'platform');

    // 广告费格子：点开填数回车存；Esc 不存；清空 = 删这个月。正在填的那一行名称下面写怎么走，不再有浮着的黑框。
    const focused = locator => locator.evaluate(el => document.activeElement === el);
    await root.locator('[data-cost-month="ad|2026-11"]').click();
    const input = root.locator('[data-cost-month-input="ad|2026-11"]');
    await input.waitFor();
    assert.ok(await focused(input));
    assert.equal(await root.locator('.cost-edit-hint').innerText(), '回车存好，跳到下一个月 · Esc 取消');
    assert.equal(await root.locator('.cost-tip').count(), 0);
    await capture(page, 'month-edit');
    // 填到一半时别处重画了页面（保存、同步都会）：格子还开着，打的字还在，没有存半截数。
    await input.fill('31');
    await page.evaluate(() => render());
    assert.equal(await root.locator('[data-cost-month-input="ad|2026-11"]').inputValue(), '31');
    assert.ok(await focused(root.locator('[data-cost-month-input="ad|2026-11"]')));
    assert.equal(store.list().months.platform.ad['2026-11'], undefined);
    // 11 月是今天所在月，后面没有能填的月份：回车只存，焦点回到这一格的按钮（原来落到 body 上）。
    await input.fill('3,100');
    await input.press('Enter');
    await root.locator('[data-cost-month="ad|2026-11"]', { hasText:'¥3,100' }).waitFor();
    assert.equal(store.list().months.platform.ad['2026-11'], 3100);
    assert.ok(await focused(root.locator('[data-cost-month="ad|2026-11"]')), 'Enter at the last month leaves focus on the cell');
    assert.match(await totals(root), /¥8,583 ¥5,483 ¥69,600$/);
    // 填的不是数字：回车留在格子里，这一行下面写红字，不弹提示；再回车还是留着；点别处 = 放弃，恢复原来的数，不再提示。
    await root.locator('[data-cost-month="ad|2026-11"]').click();
    await input.fill('abc');
    await input.press('Enter');
    await root.locator('.cost-edit-hint.err').waitFor();
    assert.equal(await root.locator('.cost-edit-hint').innerText(), '只填数字，例如 1299.00');
    assert.ok(await input.evaluate(el => el.classList.contains('err') && document.activeElement === el && el.value === 'abc'));
    await input.press('Enter');
    assert.ok(await focused(input));
    await root.locator('.cost-year-title').click();
    await root.locator('[data-cost-month="ad|2026-11"]', { hasText:'¥3,100' }).waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#toast').evaluate(el => /没存/.test(el.textContent)), false, 'no toast for a wrong number');
    assert.equal(store.list().months.platform.ad['2026-11'], 3100);
    // 两个窗口改同一个月：打开这一格以后别处改成了 4,000，这里再存就不覆盖，读回 4,000 并说清楚。
    await root.locator('[data-cost-month="ad|2026-11"]').click();
    store.setMonth({ book:'platform', kind:'ad', month:'2026-11', amount:4000 });
    await input.fill('5000');
    await input.press('Enter');
    await root.locator('[data-cost-month="ad|2026-11"]', { hasText:'¥4,000' }).waitFor();
    assert.match(await page.locator('#toast').innerText(), /11 月广告费在别处改过，现在是 ¥4,000，这次没存/);
    assert.equal(store.list().months.platform.ad['2026-11'], 4000);
    await root.locator('[data-cost-month="ad|2026-11"]').click();
    await input.fill('3100');
    await input.press('Enter');
    await root.locator('[data-cost-month="ad|2026-11"]', { hasText:'¥3,100' }).waitFor();
    await root.locator('[data-cost-month="ad|2026-10"]').click();
    await root.locator('[data-cost-month-input="ad|2026-10"]').fill('1');
    await root.locator('[data-cost-month-input="ad|2026-10"]').press('Escape');
    await root.locator('[data-cost-month="ad|2026-10"]', { hasText:'¥9,500' }).waitFor();
    assert.equal(store.list().months.platform.ad['2026-10'], 9500);
    assert.ok(await focused(root.locator('[data-cost-month="ad|2026-10"]')), 'Escape goes back to the cell');
    // 填着一格直接点下一格：前一格存好，点的那一格打开（存的时候表重画，那一下点击本来落空）。
    await root.locator('[data-cost-month="ad|2026-09"]').click();
    await root.locator('[data-cost-month-input="ad|2026-09"]').fill('700');
    await root.locator('[data-cost-month="ad|2026-08"]').click();
    await root.locator('[data-cost-month-input="ad|2026-08"]').waitFor();
    assert.equal(store.list().months.platform.ad['2026-09'], 700);
    assert.ok(await focused(root.locator('[data-cost-month-input="ad|2026-08"]')));
    // 没改数也一样接着开下一格。
    await root.locator('[data-cost-month="ad|2026-07"]').click();
    await root.locator('[data-cost-month-input="ad|2026-07"]').waitFor();
    await root.locator('[data-cost-month-input="ad|2026-07"]').press('Escape');
    // 回车存好跳到同一行下一个月；Shift + Tab 回上一个月，Tab 往下一个月，都先存好这一格。
    await root.locator('[data-cost-month="ad|2026-09"]').click();
    await root.locator('[data-cost-month-input="ad|2026-09"]').fill('');
    await root.locator('[data-cost-month-input="ad|2026-09"]').press('Enter');
    await root.locator('[data-cost-month="ad|2026-09"].empty').waitFor();
    assert.ok(await focused(root.locator('[data-cost-month-input="ad|2026-10"]')), 'Enter opens the next month');
    assert.equal(await root.locator('[data-cost-month-input="ad|2026-10"]').inputValue(), '9500');
    await root.locator('[data-cost-month-input="ad|2026-10"]').press('Shift+Tab');
    assert.ok(await focused(root.locator('[data-cost-month-input="ad|2026-09"]')), 'Shift+Tab goes back a month');
    await root.locator('[data-cost-month-input="ad|2026-09"]').press('Tab');
    await root.locator('[data-cost-month-input="ad|2026-10"]').fill('');
    await root.locator('[data-cost-month-input="ad|2026-10"]').press('Tab');
    await root.locator('[data-cost-month="ad|2026-10"].empty').waitFor();
    assert.ok(await focused(root.locator('[data-cost-month-input="ad|2026-11"]')), 'Tab saves and opens the next month');
    await root.locator('[data-cost-month-input="ad|2026-11"]').press('Escape');
    assert.equal(store.list().months.platform.ad['2026-09'], undefined);
    assert.equal(store.list().months.platform.ad['2026-10'], undefined);
    assert.equal(store.list().months.platform.ad['2026-11'], 3100);

    // 记一笔顶级展位：开始日改了，结束日跟着保持一年；下面写出从几月到几月、每月多少。
    await root.locator('[data-cost-action="add"]').click();
    const modal = page.locator('#costModal');
    await modal.locator('#costName').waitFor({ state:'visible' });
    assert.equal(await page.locator('#costModalTitle').innerText(), '记一笔平台费用');
    assert.equal(await modal.locator('[data-cost-kind]').isVisible(), false, 'platform modes need no category');
    assert.equal(await modal.locator('#costEnd').inputValue(), '2027-11-19');
    // 名称下面一排点一下就填：基础会员是出口通、金品诚企；顶级展位列用过的关键词。有这一排时不再写灰字提示。
    assert.deepEqual(await modal.locator('[data-cost-names] button').allInnerTexts(), ['出口通', '金品诚企']);
    assert.equal(await modal.locator('#costNameHint').isVisible(), false);
    await modal.locator('[data-cost-names] button', { hasText:'金品诚企' }).click();
    assert.equal(await modal.locator('#costName').inputValue(), '金品诚企');
    assert.equal(await modal.locator('[data-cost-names] .subs-opt.on').innerText(), '金品诚企');
    await modal.locator('#costName').fill('');
    // 只切了分段、别的没动：关掉不问放弃。
    await modal.locator('[data-cost-mode] [data-value="top"]').click();
    assert.deepEqual(await modal.locator('[data-cost-names] button').allInnerTexts(), ['human hair wigs']);
    await modal.locator('.subs-mh [data-cost-action="close"]').click();
    await modal.waitFor({ state:'hidden' });
    assert.equal(await page.locator('#confirmModal').evaluate(el => el.classList.contains('open')), false, 'switching a tab alone is not an unsaved change');
    await root.locator('[data-cost-action="add"]').click();
    await modal.locator('#costName').waitFor({ state:'visible' });
    await modal.locator('[data-cost-mode] [data-value="top"]').click();
    await modal.locator('#costName').fill('eyelash extensions');
    // 平分到最后一个月的零头不到 1 元：只写「每月」。
    await modal.locator('#costAmount').fill('28000');
    assert.match(squash(await modal.locator('#costPreview p').innerText()), /：每月 ¥2,333$/);
    await modal.locator('#costAmount').fill('24000');
    await modal.locator('#costStart').click();
    await modal.locator('#costStart').fill('2026-09-10');
    await modal.locator('#costName').click();
    assert.equal(await modal.locator('#costEnd').inputValue(), '2027-09-09');
    assert.equal(squash(await modal.locator('#costPreview p').innerText()), '按月平分到 2026 年 9 月 – 2027 年 8 月，共 12 个月：每月 ¥2,000');
    assert.equal(await modal.locator('[data-cost-length] .subs-opt.on').innerText(), '一年');
    assert.deepEqual(await page.evaluate(() => otsUnsavedForms()), ['平台费用'], 'an unsaved entry stops quitting');
    await capture(page, 'editor');
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    const added = store.list().items.find(item => item.name === 'eyelash extensions');
    assert.deepEqual([added.book, added.kind, added.per, added.amount, added.startsOn, added.endsOn], ['platform', 'top', 'total', 24000, '2026-09-10', '2027-09-09']);
    await root.locator('[data-cost-edit]', { hasText:'eyelash extensions' }).waitFor();
    assert.equal(await root.locator('.cost-table tbody tr', { hasText:'eyelash extensions' }).locator('td.on').count(), 4);

    // 改：点名字打开，改金额保存。
    await root.locator('[data-cost-edit]', { hasText:'eyelash extensions' }).click();
    await modal.locator('#costAmount').waitFor({ state:'visible' });
    assert.equal(await page.locator('#costModalTitle').innerText(), '改一笔平台费用');
    assert.equal(await modal.locator('[data-cost-mode] [data-value="ad"]').isVisible(), false, 'a yearly fee cannot turn into an ad month');
    await modal.locator('#costAmount').fill('12000');
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    assert.equal(store.list().items.find(item => item.id === added.id).amount, 12000);

    // 两个窗口改同一笔：这里打开以后别处改成了 15,000。保存、再点一次保存、删除都不盖掉它；关掉重新打开看到的是最新的。
    // 以前第二次点保存就把别处的改动盖掉了，也不说。
    const amountNow = () => store.list().items.find(item => item.id === added.id)?.amount;
    await root.locator('[data-cost-edit]', { hasText:'eyelash extensions' }).click();
    await modal.locator('#costAmount').fill('9000');
    const opened = store.list().items.find(item => item.id === added.id);
    store.save({ book:'platform', item:{ ...opened, amount:15000 }, baseUpdatedAt:opened.updatedAt });
    for (const button of ['#costSave', '#costSave', '#costDelete']) {
      await page.evaluate(() => showCostError(''));
      await modal.locator(button).click();
      await page.waitForFunction(() => document.getElementById('costError').innerText && !costState.loading && !costBusy || !document.getElementById('costModal').classList.contains('open'));
      assert.equal(amountNow(), 15000, `${button} keeps the other window's change`);
      assert.equal(await page.locator('#costError').innerText(), '这一笔在别处改过，已读回最新的，请关掉重新打开再改');
    }
    await page.evaluate(() => closeCostEditor());
    await modal.waitFor({ state:'hidden' });
    await root.locator('[data-cost-edit]', { hasText:'eyelash extensions' }).click();
    assert.equal(await modal.locator('#costAmount').inputValue(), '15000');
    await modal.locator('#costAmount').fill('12000');
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    assert.equal(amountNow(), 12000);

    // 删：删掉后 6 秒内能撤销，回来的是同一笔。
    await root.locator('[data-cost-edit]', { hasText:'eyelash extensions' }).click();
    await modal.locator('#costDelete').click();
    await modal.waitFor({ state:'hidden' });
    assert.equal(store.list().items.some(item => item.id === added.id), false);
    await page.locator('#toast .toast-undo').last().click();
    await root.locator('[data-cost-edit]', { hasText:'eyelash extensions' }).waitFor();
    assert.equal(store.list().items.find(item => item.id === added.id).amount, 12000);

    // 必填：没名字不存，标出那一栏。
    await root.locator('[data-cost-action="add"]').click();
    await modal.locator('#costAmount').fill('100');
    await modal.locator('#costSave').click();
    assert.equal(await page.locator('#costError').innerText(), '请填写名称');
    await page.evaluate(() => closeCostEditor());

    // 弹窗里也能记广告费：默认这个月，带出已经填的数。
    await root.locator('[data-cost-action="add"]').click();
    await modal.locator('[data-cost-mode] [data-value="ad"]').click();
    assert.equal(await modal.locator('#costName').isVisible(), false);
    assert.equal(await modal.locator('#costMonth').inputValue(), '2026-11');
    assert.equal(await modal.locator('#costMonthAmount').inputValue(), '3100');
    await modal.locator('#costMonthAmount').fill('3300');
    await capture(page, 'editor-ad');
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    assert.equal(store.list().months.platform.ad['2026-11'], 3300);

    // 年份：往前看到去年的出口通从 3 月摊起；往后最多到最后一笔摊完的那年。
    await root.locator('[data-cost-year="-1"]').click();
    assert.equal(await root.locator('.cost-year-title').innerText(), '2025年');
    assert.equal(await rows(root).nth(1).locator('td.on').count(), 10);
    assert.equal(await root.locator('[data-cost-year="-1"]').isDisabled(), true);
    await root.locator('[data-cost-year="1"]').click();
    await root.locator('[data-cost-year="1"]').click();
    assert.equal(await root.locator('.cost-year-title').innerText(), '2027年');
    assert.equal(await root.locator('[data-cost-year="1"]').isDisabled(), true);
    assert.match((await stats(root))[1], /最高的月份/);
    await root.locator('[data-cost-year="-1"]').click();

    // 导出：月份一行的 CSV（带 BOM），Excel 能直接打开。
    await root.locator('[data-cost-action="export"]').click();
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('已导出'));
    assert.equal(exported.at(-1).name, '平台费用-2026.csv');
    assert.equal(exported.at(-1).text.charCodeAt(0), 0xfeff);
    const lines = exported.at(-1).text.slice(1).trim().split('\r\n');
    assert.equal(lines[0], '月份,基础会员,问鼎,顶级展位,广告费,合计');
    assert.equal(lines[11], '2026-11,2483.33,0.00,4000.00,3300.00,9783.33');

    // 公司成本：二级菜单最后一项。工资每月固定 16,000，房租预付 24,000 从 7 月起按月平分，水电按月填。
    await page.locator('#navCosts [data-page="company"]').click();
    const firm = page.locator('.cost-page[data-cost-book="company"]');
    await firm.locator('.cost-table').waitFor();
    await page.waitForFunction(() => /18,820/.test(document.querySelector('[data-cost-book="company"] .cost-stats').textContent));
    assert.equal(new URL(page.url()).hash, '#company');
    assert.deepEqual(await stats(firm), [
      '今年合计 ¥204,820 1–12 月 · 含 12 月已排定的固定开支和预付',
      '本月 11 月 ¥18,820 固定和预付 ¥18,000 · 零星 ¥820',
      '每月平均 ¥16,800 1–10 月，整月才算',
      '以后已排定 ¥30,000 固定和预付 · 最后到 2027 年 6 月'
    ]);
    // 占全部 = 公司成本 + 平台费用（这页之前的操作后是 ¥64,300）。
    // 12-31 结束、今天 11-20：还有 41 天，那半句标黄。
    assert.equal(await rowText(firm, 1), `工资社保 · 业务 2 人 2026-12-31 为止 · 还有 41 天 · 每月固定 ${Array(12).fill('¥16,000').join(' ')} ¥192,000 71.3%`);
    assert.match(await rowText(firm, 2), /^房租物业 · 办公室 2026-07-01 至 2027-06-30 · 总额 ¥24,000 .* ¥12,000 4\.5%$/);
    assert.deepEqual(await firm.locator('.cost-table tbody tr .cost-name b').allInnerTexts().then(list => list.slice(2)), ['水电网络', '办公杂费', '交通差旅', '其他零星']);
    assert.equal(await firm.locator('[data-cost-month="utility|2026-11"]').innerText(), '¥820');
    // 按类别汇总并进了表：第一行叫公司成本合计，按月填的也有占全部；底下接平台费用和全部开支，每个月都有。
    assert.equal(await totals(firm), '公司成本合计 ¥16,000 ¥16,000 ¥16,000 ¥16,000 ¥16,000 ¥16,000 ¥18,000 ¥18,000 ¥18,000 ¥18,000 ¥18,820 ¥18,000 ¥204,820 76.1%');
    assert.match(await firm.locator('tr', { hasText:'水电网络' }).innerText().then(squash), / ¥820 0\.3%$/);
    assert.equal(await firm.locator('tr.cost-side').innerText().then(squash), '平台费用› ¥8,683 ¥2,483 ¥2,483 ¥2,483 ¥2,483 ¥5,483 ¥5,483 ¥5,483 ¥6,483 ¥6,483 ¥9,783 ¥6,483 ¥64,300 23.9%');
    assert.match(await firm.locator('tr.cost-all').innerText().then(squash), /^全部开支 公司成本 \+ 平台费用，不含续费页 ¥24,683 .* ¥28,603 ¥24,483 ¥269,120 100\.0%$/);
    assert.equal(await firm.locator('.cost-overview, .cost-sum-table').count(), 0);
    await capture(page, 'company');

    // 记一笔每月固定的：默认从这个月 1 号到明年这个月底；换类别、预览写出每月多少和合计。
    await firm.locator('[data-cost-action="add"]').click();
    await modal.locator('#costName').waitFor({ state:'visible' });
    assert.equal(await page.locator('#costModalTitle').innerText(), '记一笔公司成本');
    assert.deepEqual(await modal.locator('[data-cost-mode] [data-value]').allInnerTexts(), ['每月固定', '预付平分', '某月一笔']);
    assert.deepEqual(await modal.locator('[data-cost-kind] [data-value]').allInnerTexts(), ['工资社保', '房租物业', '软件服务', '其他固定']);
    // 每月固定的结束日可选，新建时留空。
    assert.deepEqual([await modal.locator('#costStart').inputValue(), await modal.locator('#costEnd').inputValue()], ['2026-11-01', '']);
    assert.equal(squash(await page.locator('#costEndLabel').innerText()), '到哪天为止可选');
    assert.equal(await modal.locator('#costEnd').getAttribute('placeholder'), '不填就一直算');
    assert.equal(await modal.locator('[data-cost-paid]').isVisible(), false, 'fixed monthly has no payment day');
    assert.equal(squash(await page.locator('#costAmountLabel').innerText()), '每月金额*');
    await modal.locator('[data-cost-kind] [data-value="service"]').click();
    await modal.locator('#costName').fill('企业邮箱');
    await modal.locator('#costAmount').fill('300');
    assert.equal(squash(await modal.locator('#costPreview p').innerText()), '2026 年 11 月起，每月 ¥300，一直算下去。涨了或停了，回来填上结束日。');
    assert.equal(await modal.locator('.cost-strip').count(), 0);
    await modal.locator('[data-cost-length] [data-months="12"]').click();
    assert.equal(await modal.locator('#costEnd').inputValue(), '2027-10-31');
    assert.equal(squash(await modal.locator('#costPreview p').innerText()), '2026 年 11 月 – 2027 年 10 月，共 12 个月：每月 ¥300，合计 ¥3,600');
    await capture(page, 'company-editor');
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    const mail = store.list().items.find(item => item.name === '企业邮箱');
    assert.deepEqual([mail.book, mail.kind, mail.per, mail.amount, mail.startsOn, mail.endsOn], ['company', 'service', 'month', 300, '2026-11-01', '2027-10-31']);
    assert.equal(await firm.locator('.cost-table tbody tr', { hasText:'企业邮箱' }).locator('td.on').count(), 2);
    // 改它：打开时是「每月固定」，类别选在软件服务。
    await firm.locator('[data-cost-edit]', { hasText:'企业邮箱' }).click();
    await modal.locator('#costAmount').waitFor({ state:'visible' });
    assert.equal(await modal.locator('[data-cost-mode] [aria-pressed="true"]').innerText(), '每月固定');
    assert.equal(await modal.locator('[data-cost-kind] [aria-pressed="true"]').innerText(), '软件服务');
    assert.equal(await modal.locator('[data-cost-mode] [data-value="once"]').isVisible(), false);
    await page.evaluate(() => closeCostEditor());

    // 某月一笔：类别换成零星的四类，带出这个月已经填的。
    await firm.locator('[data-cost-action="add"]').click();
    await modal.locator('[data-cost-mode] [data-value="once"]').click();
    assert.deepEqual(await modal.locator('[data-cost-kind] [data-value]').allInnerTexts(), ['水电网络', '办公杂费', '交通差旅', '其他零星']);
    assert.equal(await modal.locator('#costMonthAmount').inputValue(), '820');
    await modal.locator('[data-cost-kind] [data-value="office"]').click();
    assert.equal(await modal.locator('#costMonthAmount').inputValue(), '');
    await modal.locator('#costMonthAmount').fill('450');
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    assert.deepEqual(store.list().months.company.office, { '2026-11':450 });
    assert.equal(await firm.locator('[data-cost-month="office|2026-11"]').innerText(), '¥450');
    // 平台费用那边不受影响。
    assert.equal(store.list().months.platform.ad['2026-11'], 3300);
    assert.equal(squash(await firm.locator('tr', { hasText:'业务 2 人' }).locator('.cost-due').innerText()), '2026-12-31 为止 · 还有 41 天');

    // 续一年：改一笔的弹窗里点，变成新的一笔，类别、名称、金额照上一笔，开始日接在它结束的第二天。
    await firm.locator('[data-cost-edit]', { hasText:'业务 2 人' }).click();
    await modal.locator('#costRenew').waitFor({ state:'visible' });
    await modal.locator('#costRenew').click();
    await page.waitForFunction(() => document.getElementById('costModalTitle').textContent.startsWith('续一年'));
    assert.equal(await page.locator('#costModalTitle').innerText(), '续一年：工资社保 · 业务 2 人');
    assert.equal(await page.locator('#costModalSub').innerText(), '名称、金额照上一期带过来了；价格变了改一下再保存');
    assert.deepEqual(await Promise.all(['#costName', '#costAmount', '#costStart', '#costEnd'].map(sel => modal.locator(sel).inputValue())), ['业务 2 人', '16000', '2027-01-01', '2027-12-31']);
    assert.equal(await modal.locator('[data-cost-mode] [aria-pressed="true"]').innerText(), '每月固定');
    assert.equal(await modal.locator('[data-cost-kind] [aria-pressed="true"]').innerText(), '工资社保');
    assert.equal(await modal.locator('#costRenew').isVisible(), false);
    await page.waitForFunction(() => document.activeElement?.id === 'costAmount' && document.activeElement.selectionEnd - document.activeElement.selectionStart === 5);
    await capture(page, 'renew');
    await modal.locator('#costAmount').fill('17000');
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    const renewed = store.list().items.filter(item => item.name === '业务 2 人');
    assert.deepEqual(renewed.map(item => [item.amount, item.startsOn, item.endsOn]), [[16000, '2026-01-01', '2026-12-31'], [17000, '2027-01-01', '2027-12-31']], 'the old one is untouched');
    // 存好跳到新的一笔所在的 2027 年。回 2026 年：续过的不再标黄；再点一次续一年：已经续过了，打开那一笔。
    assert.equal(await firm.locator('.cost-year-title').innerText(), '2027年');
    await firm.locator('[data-cost-year="-1"]').click();
    await firm.locator('tr', { hasText:'业务 2 人' }).locator('.cost-name small').filter({ hasText:'2026 年 1 月 – 2026 年 12 月 · 每月固定' }).waitFor();
    assert.equal(await firm.locator('.cost-due').count(), 0);
    await firm.locator('[data-cost-edit]', { hasText:'业务 2 人' }).click();
    await modal.locator('#costRenew').click();
    await page.waitForFunction(() => document.getElementById('costStart').value === '2027-01-01');
    assert.equal(await page.locator('#costModalTitle').innerText(), '改一笔公司成本');
    assert.match(await page.locator('#toast').innerText(), /已经续过了/);
    await page.evaluate(() => closeCostEditor());

    // 每月固定不填结束日：从开始那个月起一直算，今年画到 12 月不收口，明年每个月都有；以后已排定不算它。
    await firm.locator('[data-cost-action="add"]').click();
    await modal.locator('#costName').fill('跟单 1 人');
    await modal.locator('#costAmount').fill('6500');
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    const follow = store.list().items.find(item => item.name === '跟单 1 人');
    assert.deepEqual([follow.per, follow.startsOn, follow.endsOn], ['month', '2026-11-01', '']);
    const followRow = firm.locator('tr', { hasText:'跟单 1 人' });
    await followRow.waitFor();
    assert.equal(squash(await followRow.locator('.cost-name small').innerText()), '2026 年 11 月起 · 每月固定');
    assert.deepEqual([await followRow.locator('td.on').count(), await followRow.locator('td.on.e').count()], [2, 0]);
    assert.equal(await firm.locator('[data-cost-fold="salary"]').innerText().then(squash), '工资社保 2 笔');
    // 12 月以后：房租 ¥30,000 + 企业邮箱 ¥300 × 11 + 续的一年工资 ¥17,000 × 12；没有结束日的跟单不算进去。
    assert.equal((await stats(firm))[3], '以后已排定 ¥237,300 固定和预付 · 最后到 2027 年 12 月', 'an open end adds nothing to what is scheduled');
    await firm.locator('[data-cost-year="1"]').click();
    assert.equal(await firm.locator('tr', { hasText:'跟单 1 人' }).locator('td.on').count(), 12);
    assert.equal(await firm.locator('[data-cost-year="1"]').isDisabled(), true, 'no end does not open endless years');
    // 填上结束日：回到按起止算。
    await firm.locator('[data-cost-edit]', { hasText:'跟单 1 人' }).click();
    await modal.locator('#costEnd').click();
    await modal.locator('#costEnd').fill('2027-03-31');
    await modal.locator('#costName').click();
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    await firm.locator('tr', { hasText:'跟单 1 人' }).locator('td.on.e').waitFor();
    assert.equal(await firm.locator('tr', { hasText:'跟单 1 人' }).locator('td.on').count(), 3);
    await firm.locator('[data-cost-year="-1"]').click();

    // 最小的窗口（默认 90% 时页面 1333 宽，100% 时 1200 宽）：两张表都不用左右滚，数字不缺字，填格子时输入框放得下六位数。
    const tableFit = root => root.locator('.cost-scroll').evaluate(box => {
      const cut = [...box.querySelectorAll('td, th')].filter(cell => {
        if (!cell.cellIndex || !cell.textContent.trim()) return false;
        const text = document.createRange();
        text.selectNodeContents(cell);
        const inner = text.getBoundingClientRect(), outer = cell.getBoundingClientRect();
        return inner.left < outer.left - 1 || inner.right > outer.right + 1;
      }).map(cell => cell.textContent.trim());
      return { extra:box.scrollWidth - box.clientWidth, cut };
    });
    for (const width of [1333, 1200]) {
      await page.setViewportSize({ width, height:760 });
      assert.deepEqual(await tableFit(firm), { extra:0, cut:[] }, `公司成本 ${width}`);
      await firm.locator('[data-cost-month="office|2026-11"]').click();
      assert.ok(await firm.locator('[data-cost-month-input]').evaluate(input => { input.value = '123456.78'; return input.scrollWidth <= input.clientWidth; }), `填格子 ${width}`);
      await page.keyboard.press('Escape');
      await page.evaluate(() => setPage('platform'));
      assert.deepEqual(await tableFit(page.locator('#page-platform')), { extra:0, cut:[] }, `平台费用 ${width}`);
      await page.evaluate(() => setPage('company'));
    }
    await page.setViewportSize({ width:1440, height:1000 });

    // 表底下的「平台费用」点一下就到平台费用那页。
    await firm.locator('[data-cost-goto="platform"]').click();
    await page.waitForFunction(() => location.hash === '#platform');
    assert.ok(await page.locator('#navCosts [data-page="platform"]').evaluate(el => el.classList.contains('active')));
    assert.ok(await page.locator('.nav-item[data-nav-group="costs"]').evaluate(el => el.classList.contains('active')));

    assert.deepEqual(errors, []);
    console.log('Costs UI test passed: monthly split and fixed monthly, sidebar sub-menu, cards, totals row, month spans, month cells, add/edit/delete/undo, years, export, company costs with the platform fees and everything at the bottom, folded categories, due dates and renewing, open-ended fixed costs, Enter/Tab through month cells, wrong numbers, a month changed elsewhere, name chips.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(`Costs UI test failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
