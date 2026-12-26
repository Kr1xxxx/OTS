#!/usr/bin/env node
// 费用 › 平台费用的四样：问鼎单独一类、顶级展位的竞拍日（60 天内在那一行标出来）和月均点击（每次点击多少钱）、
// 「记一笔」里的粘贴表格（Excel 复制的制表符文字，带引号的换行和千分位，认表头、认类别、已记过跳过、一次记好几笔），导出多的三列。
// 接口用真的存储模块（内存里的 SQLite）接住。数都是编的。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createCostStore } = require('../mac-app/cost-store');
const { html } = require('./helpers/page-source');

const now = new Date('2026-11-20T10:00:00+08:00');
const squash = text => text.replace(/\s+/g, ' ').trim();

(async () => {
  const browser = await chromium.launch({ headless:true });
  const errors = [];
  try {
    const store = createCostStore(new DatabaseSync(':memory:'));
    const platform = item => store.save({ book:'platform', item }).item;
    platform({ kind:'base', name:'出口通', amount:29800, startsOn:'2026-01-01', endsOn:'2026-12-31' });
    platform({ kind:'wending', name:'问鼎 2026', amount:24000, startsOn:'2026-07-01', endsOn:'2027-06-30' });
    platform({ kind:'top', name:'lash trays wholesale', amount:4785, startsOn:'2026-01-01', endsOn:'2026-12-31', auctionOn:'2026-12-13' });
    platform({ kind:'top', name:'cashmere lash extensions', amount:8200, startsOn:'2026-04-01', endsOn:'2027-03-31', auctionOn:'2026-10-08', clicks:129 });
    const dear = platform({ kind:'top', name:'volume lash trays', amount:4350, startsOn:'2026-02-01', endsOn:'2027-01-31', clicks:6 });
    platform({ kind:'top', name:'lash extensions wholesale', amount:5530, startsOn:'2026-03-01', endsOn:'2027-02-28', clicks:47 });
    platform({ kind:'top', name:'old keyword', amount:3000, startsOn:'2025-01-01', endsOn:'2025-12-31', auctionOn:'2025-11-01' });
    const exported = [];
    let failNextBatch = false;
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
          if (pathname.endsWith('/save-many') && failNextBatch) {
            failNextBatch = false;
            return route.fulfill({ status:400, json:{ ok:false, message:'第 2 笔：金额无效', index:1 } });
          }
          const result = pathname === '/api/costs' ? store.list() : pathname.endsWith('/save-many') ? store.saveMany(body)
            : pathname.endsWith('/save') ? store.save(body) : pathname.endsWith('/delete') ? store.remove(body) : store.setMonth(body);
          return route.fulfill({ json:result });
        } catch (error) {
          return route.fulfill({ status:error.status || 500, json:{ ...error.publicDetails, ok:false, message:error.message } });
        }
      }
      return route.fulfill({ json:{ ok:true } });
    });
    await page.goto('http://127.0.0.1:47999/trade-order-system.html#platform');
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    const root = page.locator('.cost-page[data-cost-book="platform"]');
    await root.locator('[data-cost-edit]', { hasText:'volume lash trays' }).waitFor();
    const line = name => root.locator('tr', { hasText:name }).locator('.cost-name small').innerText().then(squash);

    // 解析：制表符分隔，引号里的换行和两个引号；日期几种写法，后面带时间的不管；表头上面的标题行不算。
    const parsed = await page.evaluate(() => [
      costPasteCells('"a ""b"""\tc\r\n\r\n"x\ny"\t2'),
      [costPasteDate('2025/4/1'), costPasteDate('2025-04-01 12:00'), costPasteDate('2025.4.1'), costPasteDate('2025年4月1日'), costPasteDate('2023/03/01 00:00: 00'), costPasteDate('2025/2/30'), costPasteDate('45748')],
      [costParseClicks('1,290'), costParseClicks('24.4', { round:true }), costParseClicks('24.4'), costParseClicks(''), costParseClicks('abc')],
      [costPasteKind('金品诚企'), costPasteKind('出口通 2026'), costPasteKind('基础费用'), costPasteKind('问鼎'), costPasteKind('lash trays')],
      costPasteRead('2026 一店顶展\n一店产品\t实付年费\t生效时间\n  x  \t8,800.00\t2026/4/1').entries.map(entry => [entry.item.name, entry.item.amount, entry.item.startsOn, entry.warn]),
      // 认不出表头：按名称、购买、生效、到期、竞拍、点击、金额；不到 7 列的金额取最后一列。
      costPasteRead('a\t2026/1/5\t2026/2/1\t2027/1/31\t8800').entries.map(entry => [entry.item.name, entry.item.paidOn, entry.item.startsOn, entry.item.endsOn, entry.item.amount]),
      costPasteRead('b\t\t2026/2/1\t2027/1/31\t2026/12/1\t30\t¥5,000').entries.map(entry => [entry.item.auctionOn, entry.item.clicks, entry.item.amount])
    ]);
    assert.deepEqual(parsed[0], [['a "b"', 'c'], ['x y', '2']]);
    assert.deepEqual(parsed[1], ['2025-04-01', '2025-04-01', '2025-04-01', '2025-04-01', '2023-03-01', '', '']);
    assert.deepEqual(parsed[2], [1290, 24, null, 0, null]);
    assert.deepEqual(parsed[3], ['base', 'base', 'base', 'wending', 'top']);
    assert.deepEqual(parsed[4], [['x', 8800, '2026-04-01', '没有到期日，按一年算到 2027-03-31，记下以后可以改']]);
    assert.deepEqual(parsed[5], [['a', '2026-01-05', '2026-02-01', '2027-01-31', 8800]]);
    assert.deepEqual(parsed[6], [['2026-12-01', 30, 5000]]);

    // 表：问鼎单独一类（自己的颜色），排在基础会员和顶级展位之间。
    const order = await root.locator('.cost-table tbody tr:not(.cost-sub):not(.cost-total)').evaluateAll(list => list.map(tr => tr.querySelector('.cost-name b, .cost-fold')?.textContent.replace(/\d+ 笔$/, '').trim()));
    assert.deepEqual(order, ['基础会员 · 出口通', '问鼎 · 问鼎 2026', '顶级展位', '广告费 · 直通车']);
    assert.equal(await root.locator('tr', { hasText:'问鼎 2026' }).locator('.cost-dot').getAttribute('class'), 'cost-dot cost-k-wending');
    assert.ok(await root.locator('tr', { hasText:'问鼎 2026' }).locator('td.on.cost-k-wending').count() > 0);
    const purple = await root.locator('tr', { hasText:'问鼎 2026' }).locator('.cost-dot').evaluate(el => getComputedStyle(el).backgroundColor);
    const blue = await root.locator('tr', { hasText:'出口通' }).locator('.cost-dot').evaluate(el => getComputedStyle(el).backgroundColor);
    assert.notEqual(purple, blue, '问鼎 has its own colour');
    assert.match(await root.locator('.cost-stack').nth(7).getAttribute('aria-label'), /^8 月 .*：基础会员 ¥[\d,]+、问鼎 ¥2,000、顶级展位/);

    // 竞拍日：60 天内橙字写还有几天（先写竞拍，再写到期）；过了而这一笔没到期写「竞拍过」（灰）；这一笔到期以后的不写。
    assert.equal(await line('lash trays wholesale'), '2026-12-13 竞拍 · 还有 23 天 · 2026-12-31 到期 · 还有 41 天 · 总额 ¥4,785');
    assert.equal(await root.locator('tr', { hasText:'lash trays wholesale' }).locator('.cost-due').count(), 2);
    assert.equal(await line('cashmere lash extensions'), '2026-10-08 竞拍过 · 总额 ¥8,200');
    assert.equal(await root.locator('tr', { hasText:'cashmere lash extensions' }).locator('.cost-bid-past').count(), 1);
    assert.equal(await root.locator('tr', { hasText:'cashmere lash extensions' }).locator('.cost-due').count(), 0);
    // 每次点击 = 总额 ÷ 月数 ÷ 月均点击：¥10 以下一位小数，超过 ¥40 整段标橙。
    assert.equal(await line('lash extensions wholesale'), '每次点击 ¥9.8 · 月均 47 次 · 总额 ¥5,530');
    assert.equal(await root.locator('tr', { hasText:'lash extensions wholesale' }).locator('.cost-due').count(), 0);
    assert.equal(await line('volume lash trays'), '每次点击 ¥60 · 月均 6 次 · 总额 ¥4,350');
    assert.equal(await root.locator('tr', { hasText:'volume lash trays' }).locator('.meta-bit > .cost-due').count(), 3, 'every item of the line');
    assert.match(await root.locator('[data-cost-edit]', { hasText:'cashmere lash extensions' }).getAttribute('title'), /\n竞拍日 2026-10-08\n每次点击 ¥5\.3 · 月均 129 次$/);
    // 宽窗口里这一行也折行：以前跟着单元格不换行，放不下的「总额」整段被裁掉，连省略号都没有。
    await page.setViewportSize({ width:1800, height:1000 });
    const wide = await root.locator('.cost-name .meta-bits').evaluateAll(list => list.map(el => ({ text:el.textContent, over:el.scrollWidth - el.clientWidth })));
    assert.ok(wide.length >= 5 && wide.every(item => item.over <= 1), `nothing is cut off in a wide window: ${JSON.stringify(wide)}`);
    await page.setViewportSize({ width:1440, height:1000 });
    await root.locator('[data-cost-year="-1"]').click();
    assert.equal(await line('old keyword'), '2025-01-01 至 2025-12-31 · 总额 ¥3,000', 'an auction long gone is not shown');
    await root.locator('[data-cost-year="1"]').click();

    // 记一笔：五个分段；竞拍日和月均点击只在顶级展位；问鼎的名称一点就填。
    const modal = page.locator('#costModal');
    await root.locator('[data-cost-action="add"]').click();
    await modal.locator('#costName').waitFor({ state:'visible' });
    assert.deepEqual(await modal.locator('[data-cost-mode] [data-value]').allInnerTexts(), ['基础会员', '问鼎', '顶级展位', '广告费', '粘贴表格']);
    assert.equal(await modal.locator('#costAuction').isVisible(), false);
    await modal.locator('[data-cost-mode] [data-value="wending"]').click();
    assert.deepEqual(await modal.locator('[data-cost-names] button').allInnerTexts(), ['问鼎']);
    assert.equal(await modal.locator('#costName').getAttribute('placeholder'), '问鼎');
    assert.equal(await modal.locator('#costClicks').isVisible(), false);
    await modal.locator('[data-cost-mode] [data-value="top"]').click();
    assert.ok(await modal.locator('#costAuction').isVisible() && await modal.locator('#costClicks').isVisible());
    await modal.locator('#costName').fill('lash glue');
    await modal.locator('#costAmount').fill('6000');
    await modal.locator('#costClicks').fill('12.5');
    await modal.locator('#costSave').click();
    assert.equal(await page.locator('#costError').innerText(), '月均点击只填整数，例如 129');
    await modal.locator('#costClicks').fill('50');
    await modal.locator('#costAuction').click();
    await modal.locator('#costAuction').fill('2027-10-01');
    await modal.locator('#costName').click();
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    const glue = store.list().items.find(item => item.name === 'lash glue');
    assert.deepEqual([glue.kind, glue.auctionOn, glue.clicks], ['top', '2027-10-01', 50]);
    await root.locator('[data-cost-edit]', { hasText:'lash glue' }).waitFor();
    assert.equal(await line('lash glue'), '每次点击 ¥10 · 月均 50 次 · 总额 ¥6,000');

    // 改：带出原来的竞拍日和月均点击；续一年不带（那是这一期的）。
    await root.locator('[data-cost-edit]', { hasText:'lash trays wholesale' }).click();
    await modal.locator('#costAuction').waitFor({ state:'visible' });
    assert.deepEqual([await modal.locator('#costAuction').inputValue(), await modal.locator('#costClicks').inputValue()], ['2026-12-13', '']);
    assert.equal(await modal.locator('[data-cost-mode] [data-value="paste"]').isVisible(), false, 'pasting is for new entries only');
    await modal.locator('#costClicks').fill('72');
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    assert.equal(store.list().items.find(item => item.name === 'lash trays wholesale').clicks, 72);
    await root.locator('[data-cost-edit]', { hasText:'lash trays wholesale' }).click();
    await modal.locator('#costRenew').click();
    await page.waitForFunction(() => document.getElementById('costModalTitle').textContent.startsWith('续一年'));
    assert.deepEqual([await modal.locator('#costAuction').inputValue(), await modal.locator('#costClicks').inputValue(), await modal.locator('#costStart').inputValue()], ['', '', '2027-01-01']);
    await page.evaluate(() => closeCostEditor());

    // 粘贴表格：粘进来以后换成认出来的那几列（月份那几列不要），下面一笔一行；类别按名称认，点一下能换。
    await root.locator('[data-cost-action="add"]').click();
    await modal.locator('[data-cost-mode] [data-value="paste"]').click();
    await modal.locator('#costPaste').waitFor({ state:'visible' });
    assert.equal(await page.locator('#costModalTitle').innerText(), '粘贴表格，一次记好几笔');
    assert.equal(await modal.locator('#costName').isVisible(), false);
    assert.ok(await modal.locator('#costPaste').evaluate(el => document.activeElement === el), 'the paste box gets the focus');
    // 没粘就点记下：说要先粘。
    await modal.locator('#costSave').click();
    assert.equal(await page.locator('#costError').innerText(), '先把表格粘进来');
    const sheet = [
      '2026 一店顶展',
      '一店产品\t购买时间\t生效时间\t到期时间\t竞拍时间\t月点击平均\t实付年费\t2026-01\t2026-02',
      'silk lash\t2026/2/11\t"2026/03/01 00:00:\n00"\t2027/2/28\t2027/1/5\t24.4\t"3,630.00"\t302.5\t302.5',
      '金品诚企\t\t2026.2.1\t2027-01-31\t\t\t¥90000\t\t',
      'new keyword\t\t2026/4/1\t\t\t\t7,091\t\t',
      '问鼎套餐\t\t2026-07-01\t2027-06-30\t\t\t120000\t\t',
      'lash trays wholesale\t\t2026-01-01\t2026-12-31\t\t\t4785\t\t',
      '合计\t\t\t\t\t\t140000\t\t'
    ].join('\r\n');
    // 真的粘贴：在框里触发 paste 的默认动作（insertText），和 Cmd+V 一样走 input 事件。
    await modal.locator('#costPaste').focus();
    await page.keyboard.insertText(sheet);
    await modal.locator('#costPasteGrid').waitFor({ state:'visible' });
    assert.equal(await modal.locator('#costPaste').isVisible(), false);
    assert.ok(await page.locator('#costSave').evaluate(el => document.activeElement === el), 'focus goes to the record button, not the page');
    assert.deepEqual(await modal.locator('#costPasteGrid th').allInnerTexts(), ['一店产品', '购买时间', '生效时间', '到期时间', '竞拍时间', '月点击平均', '实付年费']);
    assert.equal(await modal.locator('#costPasteGrid tbody tr').count(), 6);
    assert.equal(await page.locator('#costPasteCount').innerText(), '认出 4 笔 · 合计 ¥220,721 · 2 行不记');
    const items = modal.locator('#costPasteList li');
    const itemText = index => items.nth(index).innerText().then(squash);
    assert.equal(await itemText(0), '✓ silk lash 顶级展位 · 2026-03-01 至 2027-02-28 · 每月 ¥303 · 付款 2026-02-11 · 竞拍 2027-01-05 · 月均点击 24 次 ¥3,630');
    assert.equal(await itemText(1), '✓ 金品诚企 基础会员 · 2026-02-01 至 2027-01-31 · 每月 ¥7,500 ¥90,000');
    assert.equal(await itemText(2), '! new keyword 顶级展位 · 2026-04-01 至 2027-03-31 · 每月 ¥591 没有到期日，按一年算到 2027-03-31，记下以后可以改 ¥7,091');
    assert.equal(await items.nth(2).getAttribute('class'), 'warn');
    assert.match(await itemText(3), /^✓ 问鼎套餐 问鼎 · /);
    assert.equal(await itemText(4), '– lash trays wholesale 已记过，跳过 ¥4,785');
    assert.equal(await itemText(5), '– 合计 没有生效时间，不记 ¥140,000');
    assert.equal(await page.locator('#costSave').innerText(), '记下 4 笔');
    // 点类别换：顶级展位 → 基础会员。
    await items.nth(2).locator('[data-cost-paste-kind]').click();
    assert.match(await itemText(2), /^! new keyword 基础会员 · /);
    assert.ok(await items.nth(2).locator('[data-cost-paste-kind]').evaluate(el => document.activeElement === el), 'focus stays on the category');
    // 有改动再关要先问。
    assert.deepEqual(await page.evaluate(() => otsUnsavedForms()), ['平台费用']);
    // 后台说某一笔不对：写出是哪一笔，一笔都没记，弹窗留着。
    failNextBatch = true;
    const before = store.list().items.length;
    await modal.locator('#costSave').click();
    await page.waitForFunction(() => document.getElementById('costError').textContent);
    assert.equal(await page.locator('#costError').innerText(), '「金品诚企」金额无效，这次一笔都没记');
    assert.equal(store.list().items.length, before);
    await modal.locator('#costSave').click();
    await modal.waitFor({ state:'hidden' });
    assert.match(await page.locator('#toast').innerText(), /记下 4 笔/);
    const saved = Object.fromEntries(store.list().items.map(item => [item.name, item]));
    assert.deepEqual([saved['silk lash'].kind, saved['silk lash'].startsOn, saved['silk lash'].endsOn, saved['silk lash'].auctionOn, saved['silk lash'].clicks, saved['silk lash'].paidOn, saved['silk lash'].amount],
      ['top', '2026-03-01', '2027-02-28', '2027-01-05', 24, '2026-02-11', 3630]);
    assert.deepEqual([saved['金品诚企'].kind, saved['new keyword'].kind, saved['new keyword'].endsOn, saved['new keyword'].clicks, saved['问鼎套餐'].kind], ['base', 'base', '2027-03-31', 0, 'wending']);
    assert.equal(store.list().items.filter(item => item.name === 'lash trays wholesale').length, 1, 'the row already there was skipped');
    await root.locator('[data-cost-edit]', { hasText:'silk lash' }).waitFor();
    assert.equal(await root.locator('[data-cost-fold="wending"]').innerText().then(squash), '问鼎 2 笔');

    // 重新粘贴：清空，回到粘贴框。
    await root.locator('[data-cost-action="add"]').click();
    await modal.locator('[data-cost-mode] [data-value="paste"]').click();
    await modal.locator('#costPaste').focus();
    await page.keyboard.insertText('一店产品\t生效时间\t实付年费\nsilk lash\t2026/3/1\t3630');
    await modal.locator('[data-cost-action="paste-again"]').waitFor({ state:'visible' });
    assert.equal(await page.locator('#costPasteCount').innerText(), '没有认出能记的：要有名称、生效时间和金额三列');
    assert.equal(await itemText(0), '– silk lash 已记过，跳过 ¥3,630');
    await modal.locator('[data-cost-action="paste-again"]').click();
    assert.ok(await modal.locator('#costPaste').evaluate(el => !el.hidden && el.value === '' && document.activeElement === el));
    assert.equal(await modal.locator('[data-cost-paste-result]').isVisible(), false);
    await page.evaluate(() => closeCostEditor());

    // 导出：明细多竞拍日、月均点击、每次点击三列。
    await root.locator('[data-cost-action="export"]').click();
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('已导出'));
    const lines = exported.at(-1).text.slice(1).trim().split('\r\n');
    assert.equal(lines[0], '月份,基础会员,问鼎,顶级展位,广告费,合计');
    assert.equal(lines.find(text => text.startsWith('明细')), '明细,记法,开始,结束,金额,2026 年里的,竞拍日,月均点击,每次点击');
    assert.equal(lines.find(text => text.startsWith('顶级展位 · volume lash trays')), '顶级展位 · volume lash trays,按月平分,2026-02-01,2027-01-31,4350.00,3987.50,,6,60.42');
    assert.equal(lines.find(text => text.startsWith('顶级展位 · lash trays wholesale')), '顶级展位 · lash trays wholesale,按月平分,2026-01-01,2026-12-31,4785.00,4785.00,2026-12-13,72,5.54');
    assert.equal(lines.find(text => text.startsWith('问鼎 · 问鼎 2026')), '问鼎 · 问鼎 2026,按月平分,2026-07-01,2027-06-30,24000.00,12000.00,,,');
    assert.equal(dear.clicks, 6);

    assert.deepEqual(errors, []);
    console.log('Costs paste UI test passed: 问鼎 as its own kind and colour, auction date within 60 days and past, cost per click and the dear mark, auction/clicks fields only for a top booth and not carried by renewing, paste parsing (quotes, line breaks, thousands, header names, no header, title rows), kinds by name and by click, skipped rows, one batch with the failing row named, paste again, export columns.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(`Costs paste UI test failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
