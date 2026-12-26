#!/usr/bin/env node
// 导出弹窗和卡片设置弹窗（真实页面 + 内存里的 /api/data、/api/save，真实鼠标键盘）：
// - 导出（设置页）：一个 Excel 文件，客户和订单各一张表，勾哪张导哪张；副标题的数跟着勾选和范围变；一样都不勾、勾了的表
//   一列都不选时按钮不能按并写出原因；「挑列」展开各自的列、「只留常用」「全选 / 全不选」；勾掉的列不进表头和数据；
//   选过的列记在本机，下次打开还是那几列，坏值回到全选；切到「备份」时换成备份的说明；
// - 订单列表的「导出」：只勾订单，带「只导出当前筛选的结果」，说明行写当前筛选和笔数，表里只有筛出来的订单；选「备份」时开关置灰；
// - 卡片设置：「已选 n / 7」和全选，全不选也算改动（Esc 先问），底部「保存」存进数据，两个开关照旧存成 redDueAmount / productTint；
//   「按产品给卡片加色条」开着时卡片左边有色条，关掉就没有。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, base, day, h } = require('./helpers/board-page');
const { freePortSync } = require('./helpers/free-port');
const { readXlsx } = require('./helpers/read-xlsx');

(async () => {
  const browser = await launchBrowser();
  try {
    const order = (id, extra = {}) => ({ ...base, id, num:`K${id}`, client:`Client ${id}`, amount:500, paidAmount:100, stage:'production', updated:`${day(2)} 10:00`, ...extra });
    const lastMonth = (() => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; })();
    const orders = [
      order('101', { productType:'假发', note:'=SUM(A1)' }),
      order('102', { productType:'睫毛' }),
      order('103', { productType:'假发', stage:'shipment' }),
      order('104', { productType:'假发', orderMonth:lastMonth, createdAt:`${lastMonth}-05` })
    ];
    // Client 101 有档案（两个电话、带 < & 的地址、公式开头的备注）；Client 105 只有档案没下过单；其余三位只在订单里。
    const customers = {
      'Client 101':{ client:'Client 101', contacts:['Ann', 'Bob'], phones:['+1 2025550101', '+1 2025550102'], emails:['ann@example.com'], addresses:['1 <A> & B St\nSuite 2'], country:'🇺🇸 美国 United States', tags:['老客户'], note:'=1+1', createdAt:'2026-01-05 09:00', updated:'2026-01-06 09:00' },
      'Client 105':{ client:'Client 105', phones:['0012345678901234567'], updated:'2026-01-07 09:00' }
    };
    const { page, store, errors, dialogs } = await openBoard(browser, { orders, customers }, { port:freePortSync() });
    // 导出走 download()：在页面里接住文件名和内容，不真的下载。
    await page.evaluate(() => {
      window.__exports = [];
      window.download = async (name, content) => { window.__exports.push(typeof content === 'string' ? { name, text:content } : { name, base64:base64FromBytes(content) }); return true; };
    });
    const lastExport = async () => {
      const file = await page.evaluate(() => window.__exports[window.__exports.length - 1]);
      return file.base64 ? { name:file.name, sheets:readXlsx(file.base64) } : file;
    };
    const today = await page.evaluate(() => datePickerToday());
    const modalOpen = id => page.evaluate(id => document.getElementById(id).classList.contains('open'), id);
    const opened = () => page.waitForFunction(() => document.getElementById('exportModal').classList.contains('open'));
    const closed = () => page.waitForFunction(() => !document.getElementById('exportModal').classList.contains('open'));
    const text = selector => page.locator(selector).first().textContent();
    const sheet = id => `#exportSheets [data-export-sheet="${id}"]`;
    const pick = (id, label) => h.click(page, `${sheet(id)} .export-sheet-head .pick-check`, label);
    const action = (id, name) => h.click(page, `${sheet(id)} [data-export-action="${name}"]`, name);
    const columnsText = id => text(`${sheet(id)} [data-export-action="columns"]`);

    // ---- 1. 设置页「导出…」：客户和订单都勾着，一次导出两张表 ----
    await page.evaluate(() => { setPage('settings'); uiSettingsTab('data'); });
    await h.click(page, '#openExportBtn', '导出…');
    await opened();
    assert.equal(await text('#exportSub'), '5 位客户 · 4 笔订单 · 全部月份');
    assert.equal(await text('#exportGoBtn'), '导出表格');
    assert.equal(await columnsText('customers'), '挑列 · 已选 25 / 25');
    assert.equal(await columnsText('orders'), '挑列 · 已选 23 / 23');
    assert.equal(await page.locator('#exportFilterRow').isVisible(), false, 'the filter switch is only there when opened from the order list');
    assert.equal(await page.locator('#exportBackupField').isVisible(), false);
    await h.click(page, '#exportGoBtn', '导出表格');
    await closed();
    let file = await lastExport();
    assert.equal(file.name, `客户和订单-${today}.xlsx`);
    assert.deepEqual(Object.keys(file.sheets), ['客户', '订单']);
    const [customerHeader, ...customerRows] = file.sheets['客户'];
    assert.deepEqual(customerRows.map(row => row[0]), ['Client 101', 'Client 102', 'Client 103', 'Client 104', 'Client 105']);
    const customer = name => Object.fromEntries(customerHeader.map((label, index) => [label, customerRows.find(row => row[0] === name)[index]]));
    const ann = customer('Client 101');
    assert.equal(ann['联系人'], 'Ann；Bob');
    assert.equal(ann['联系电话'], '+1 2025550101；+1 2025550102');
    assert.equal(ann['客户地址'], '1 <A> & B St\nSuite 2');
    assert.equal(ann['客户标签'], '老客户');
    assert.equal(ann['客户备注'], '=1+1', 'text that looks like a formula stays text (a shared string)');
    assert.deepEqual([ann['订单数'], ann['成交额 USD'], ann['已收 USD'], ann['待收 USD']], [1, 500, 100, 400]);
    assert.equal(ann['建档日期'], '2026-01-05');
    const noOrder = customer('Client 105');
    assert.deepEqual([noOrder['订单数'], noOrder['成交额 USD'], noOrder['最近下单']], [0, 0, '']);
    assert.equal(typeof noOrder['联系电话'], 'string', 'a phone number is never turned into a number');
    assert.equal(customer('Client 102')['建档日期'], '', 'a client without a profile has no profile date');
    const [orderHeader, ...orderRows] = file.sheets['订单'];
    assert.equal(orderHeader.length, 23);
    assert.deepEqual(orderRows.map(row => row[0]).sort(), ['K101', 'K102', 'K103', 'K104']);
    assert.equal(orderRows.find(row => row[0] === 'K101')[orderHeader.indexOf('订单备注')], '=SUM(A1)');
    assert.equal(orderRows[0][orderHeader.indexOf('订单金额')], 500, 'amounts are numbers, so Excel can add them up');

    // ---- 2. 勾内容：一样都不勾不能导；只勾客户就没有订单范围；表格 / 备份切换 ----
    await h.click(page, '#openExportBtn', '导出…');
    await opened();
    await pick('orders', '订单');
    assert.equal(await text('#exportSub'), '5 位客户');
    assert.equal(await page.locator('#exportMonthField').isVisible(), false, 'the month range is about orders');
    await pick('customers', '客户');
    assert.equal(await page.locator('#exportGoBtn').isDisabled(), true);
    assert.equal(await text('#exportFootInfo'), '客户、订单、收款记录、订单明细至少勾一样');
    await pick('customers', '客户');
    await h.click(page, '#exportGoBtn', '导出表格');
    await closed();
    file = await lastExport();
    assert.equal(file.name, `客户-${today}.xlsx`);
    assert.deepEqual(Object.keys(file.sheets), ['客户']);
    await h.click(page, '#openExportBtn', '导出…');
    await opened();
    await h.click(page, '#exportModal .pick-option:has(input[value="json"])', '备份');
    assert.equal(await text('#exportGoBtn'), '导出备份');
    assert.equal(await page.locator('#exportSheetsField').isVisible(), false, 'nothing to pick for a backup');
    assert.equal(await page.locator('#exportBackupField').isVisible(), true);
    assert.equal(await page.locator('#exportBackupMonthNote').isVisible(), false);
    await page.selectOption('#exportMonth', lastMonth);
    assert.match(await text('#exportSub'), /^1 笔订单 · /);
    assert.equal(await page.locator('#exportBackupMonthNote').isVisible(), true, 'a one-month backup says it only merges when imported');
    // 键盘：在卡片上按 ← 回到「表格」。范围只管订单，客户还是全部。
    await page.locator('#exportModal input[value="json"]').focus();
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.getElementById('exportGoBtn').textContent === '导出表格');
    assert.match(await text('#exportSub'), /^5 位客户 · 1 笔订单 · /);
    await page.selectOption('#exportMonth', 'all');

    // ---- 3. 挑列：只留常用、全不选（按钮不能按）、全选；勾掉的列不进表 ----
    assert.equal(await page.locator('#exportColumns-orders').isVisible(), false, 'columns stay folded until asked for');
    await action('orders', 'columns');
    assert.equal(await page.locator('#exportColumns-orders').isVisible(), true);
    await action('orders', 'common');
    assert.equal(await columnsText('orders'), '收起 · 已选 12 / 23');
    await action('orders', 'all');
    assert.equal(await columnsText('orders'), '收起 · 已选 23 / 23');
    await action('orders', 'all');
    assert.equal(await columnsText('orders'), '收起 · 已选 0 / 23');
    assert.equal(await page.locator('#exportGoBtn').isDisabled(), true, 'nothing to export without a column');
    assert.equal(await text('#exportFootInfo'), '「订单」至少选一列');
    for (const key of ['note', 'num', 'amount']) await h.click(page, `#exportColumns-orders .pick-check:has(input[value="${key}"])`, key);
    await action('customers', 'columns');
    assert.equal(await page.locator('#exportColumns-orders').isVisible(), false, 'one column list open at a time');
    await action('customers', 'common');
    await h.click(page, '#exportGoBtn', '导出表格');
    await closed();
    file = await lastExport();
    // 列按表格里的固定顺序排（不按点的先后）。
    assert.deepEqual(file.sheets['订单'][0], ['订单号', '订单金额', '订单备注']);
    assert.deepEqual(file.sheets['订单'].find(row => row[0] === 'K101'), ['K101', 500, '=SUM(A1)']);
    assert.equal(file.sheets['订单'].length, 5);
    assert.equal(file.sheets['客户'][0].length, 12);

    // ---- 4. 选过的列记在本机：再打开还是那几列；坏值回到全选 ----
    await h.click(page, '#openExportBtn', '导出…');
    await opened();
    assert.equal(await columnsText('orders'), '挑列 · 已选 3 / 23');
    assert.equal(await columnsText('customers'), '挑列 · 已选 12 / 25');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('ots-export-columns-v1'))), ['num', 'amount', 'note']);
    await h.click(page, '#exportCancelBtn', '取消');
    await closed();
    await page.evaluate(() => localStorage.setItem('ots-export-columns-v1', '{"bad":1}'));
    await h.click(page, '#openExportBtn', '导出…');
    await opened();
    assert.equal(await columnsText('orders'), '挑列 · 已选 23 / 23', 'an unreadable choice falls back to every column');
    await page.keyboard.press('Escape');
    await closed();
    // 「来源」是后来加的一列：以前全选的跟着有，以前挑过几列的不变，自己去掉的不再冒出来。
    const customerColumns = saved => page.evaluate(saved => {
      localStorage.setItem('ots-export-customer-columns-v1', JSON.stringify(saved));
      return exportStoredColumns('customers');
    }, saved);
    const everyColumn = await page.evaluate(() => exportSheets.customers.columns.map(column => column.key));
    const beforeSource = everyColumn.filter(key => key !== 'source');
    assert.deepEqual(await customerColumns(beforeSource), everyColumn);
    assert.deepEqual(await customerColumns(['client', 'emails']), ['client', 'emails']);
    await h.click(page, '#openExportBtn', '导出…');
    await opened();
    await page.evaluate(() => { exportSetColumns('customers', exportSheets.customers.columns.map(column => column.key).filter(key => key !== 'source')); exportSaveColumns('customers'); });
    assert.deepEqual(await page.evaluate(() => exportStoredColumns('customers')), beforeSource);
    await page.keyboard.press('Escape');
    await closed();

    // ---- 4b. 订单列表「导出」：只勾订单，只导出当前筛选的结果 ----
    await page.evaluate(() => setPage('order-list'));
    await page.selectOption('#orderListProductFilter', '假发');
    await page.selectOption('#orderListStageFilter', 'production');
    await h.click(page, '#orderListExportBtn', '导出');
    await opened();
    assert.equal(await page.locator('#exportFilterToggle').isChecked(), true);
    assert.equal(await page.locator('#exportColumns-orders').isVisible(), true, 'from the order list the order columns are open');
    assert.equal(await text('#exportSub'), '2 笔订单 · 订单列表当前筛选');
    assert.match(await text('#exportFilterDesc'), /订单列表现在筛的是：.*生产中.*假发.*，2 笔/);
    assert.equal(await page.locator('#exportMonthField').isVisible(), false, 'the month range does not apply to the filtered list');
    await h.click(page, '#exportGoBtn', '导出表格');
    await closed();
    file = await lastExport();
    assert.equal(file.name, `订单-当前筛选-${today}.xlsx`);
    assert.deepEqual(Object.keys(file.sheets), ['订单']);
    assert.deepEqual(file.sheets['订单'].slice(1).map(row => row[0]).sort(), ['K101', 'K104']);
    // 选「备份」：开关置灰并说明原因，备份照月份导出全部。
    await h.click(page, '#orderListExportBtn', '导出');
    await opened();
    await h.click(page, '#exportModal .pick-option:has(input[value="json"])', '备份');
    assert.equal(await page.locator('#exportFilterToggle').isDisabled(), true);
    assert.match(await text('#exportFilterDesc'), /只能导出成表格/);
    assert.equal(await text('#exportSub'), '4 笔订单 · 全部月份');
    await h.click(page, '#exportGoBtn', '导出备份');
    await closed();
    file = await lastExport();
    assert.equal(file.name, 'trade-orders-backup-all.json');
    assert.equal(JSON.parse(file.text).data.orders.length, 4);
    // 关掉开关：按月份导出。
    await h.click(page, '#orderListExportBtn', '导出');
    await opened();
    await h.click(page, '#exportFilterRow', '只导出当前筛选的结果');
    assert.equal(await text('#exportSub'), '4 笔订单 · 全部月份');
    assert.equal(await page.locator('#exportMonthField').isVisible(), true);
    await h.click(page, '#exportCloseBtn', '×');
    await closed();

    // ---- 5. 卡片设置：计数、全选、改动保护、底部保存、两个开关 ----
    await page.evaluate(() => { setPage('dashboard'); document.querySelector('.board-panel')?.scrollIntoView({ block:'start' }); });
    // 色条是 inset 3px 的阴影（卡片本来的阴影里也有一条 1px 的 inset 高光，不算）。
    const stripe = id => page.evaluate(id => getComputedStyle(document.querySelector(`#pipeline .board-card[data-id="${id}"]`)).boxShadow.includes(' 3px 0px 0px 0px inset'), id);
    assert.equal(await stripe('101'), true, 'product colour stripe is shown while 按产品给卡片加色条 is on');
    await h.click(page, '#boardCardSettingsBtn', '卡片设置');
    await page.waitForFunction(() => document.getElementById('boardCardSettingsModal').classList.contains('open'));
    assert.equal(await text('#boardCardShowCount'), '已选 7 / 7');
    assert.equal(await text('#boardCardShowAllBtn'), '全不选');
    assert.deepEqual(await page.locator('#boardCardSettingsFields .pick-check').allTextContents(), ['客户等级图标', '订单号', '下单时间', '产品标签', '收款方式', '加急标签', '金额']);
    assert.equal(await page.locator('#boardCardSettingsSwitches input[role="switch"]').count(), 2);
    await h.click(page, '#boardCardShowAllBtn', '全不选');
    assert.equal(await text('#boardCardShowCount'), '已选 0 / 7');
    assert.equal(await text('#boardCardShowAllBtn'), '全选');
    // 全不选也是改动：Esc 先问「放弃修改？」，选继续编辑留在弹窗里。
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('confirmModal').classList.contains('open'));
    await h.click(page, '#confirmCancelBtn', '继续编辑');
    await page.waitForFunction(() => !document.getElementById('confirmModal').classList.contains('open'));
    assert.equal(await modalOpen('boardCardSettingsModal'), true);
    await h.click(page, '#boardCardShowAllBtn', '全选');
    await h.click(page, '#boardCardSettingsFields .pick-check:has(input[name="showOrderDate"])', '下单时间');
    // 现在的样式不画色条，这个开关也不列；「原来的样子」才有。
    const tint = page.locator('#boardCardSettingsSwitches .pick-switch:has(input[name="productTint"])');
    assert.equal(await tint.isVisible(), false);
    await page.evaluate(() => uiApplySkin('classic'));
    assert.equal(await tint.isVisible(), true);
    await h.click(page, '#boardCardSettingsSwitches .pick-switch:has(input[name="productTint"])', '按产品给卡片加色条');
    const savesBefore = store.saves;
    await h.click(page, '#boardCardSettingsSaveBtn', '保存');
    await page.waitForFunction(() => !document.getElementById('boardCardSettingsModal').classList.contains('open'));
    await h.flush(page);
    await page.waitForFunction(() => window.pendingSaveStatus().pending === false);
    assert.ok(store.saves > savesBefore, 'the card settings were saved');
    const saved = store.current.data.boardCardSettings;
    assert.equal(saved.showOrderDate, false);
    assert.equal(saved.productTint, false);
    assert.equal(saved.redDueAmount, true);
    assert.equal(saved.showOrderNumber, true);
    assert.equal(await stripe('101'), false, 'no stripe once 按产品给卡片加色条 is off');
    // 「取消」：没改过就直接关。
    await h.click(page, '#boardCardSettingsBtn', '卡片设置');
    await page.waitForFunction(() => document.getElementById('boardCardSettingsModal').classList.contains('open'));
    assert.equal(await text('#boardCardShowCount'), '已选 6 / 7');
    await h.click(page, '#boardCardSettingsCancelBtn', '取消');
    await page.waitForFunction(() => !document.getElementById('boardCardSettingsModal').classList.contains('open'));

    assert.deepEqual(dialogs, [], 'no native dialogs');
    assert.deepEqual(errors, [], `page errors: ${errors.join(' | ')}`);
    console.log('Export / card settings dialogs UI passed: format cards, column picker + memory, CSV columns, filtered export from the order list, card settings count / select all / guard / save / switches.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
