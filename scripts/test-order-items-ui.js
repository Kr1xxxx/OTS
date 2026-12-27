#!/usr/bin/env node
// 订单明细（真实页面 + 内存里的 /api/save，真实鼠标键盘）：
// - 新建订单里点「＋订单明细」展开，回车加一行，小计和合计跟着算；和订单金额不一样只提示，点「用明细合计」才改订单金额；
// - 抽屉里改单价、删一行、加运费，算作没保存的改动，存下来、写进记录；抽屉就地重画后没保存的明细还在；不认识的字段留着；
// - 不填明细的单照常保存，不多出 items；复制带明细；垃圾箱 / 已删除的单只能看；
// - 粘贴识别填进明细，已有的先问；「一起确认客户和订单」带过去；搜索、导出、藏起金额都管到它。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, base, day, h } = require('./helpers/board-page');
const { freePortSync } = require('./helpers/free-port');
const { readXlsx } = require('./helpers/read-xlsx');

const order = (id, extra = {}) => ({ ...base, id, num:`IT-${id}`, client:`Item Buyer ${id}`, amount:1000, paidAmount:300, orderType:'定金订单', depositAmount:300, depositPercent:30, stage:'production', updated:`${day(1)} 10:00`, ...extra });
const wig = { name:'Lace wig', spec:'22 inch', qty:5, unit:'pcs', unitPrice:120 };
const clip = { name:'Clip-in set', spec:'20 inch', qty:10, unit:'sets', unitPrice:33.5 };
const data = () => ({
  orders:[order('1', { items:[{ ...wig, hsCode:'6704' }, clip] }), order('2')],
  deletedOrders:[order('3', { items:[wig, { name:'Gift', qty:1 }], deletedAt:`${day(1)} 10:00` })]
});
const form = '#orderForm';
const drawer = '#orderDetailBody';
const cell = (page, host, name, row = 0) => page.locator(`${host} [data-item-field="${name}"]`).nth(row);
const foot = (page, host) => page.locator(`${host} .order-items-foot`).innerText().then(text => text.replace(/\s+/g, ' ').trim());
const order1 = (page, id) => h.order(page, id);

(async () => {
  const browser = await launchBrowser();
  try {
    const { page, context, store, errors, dialogs } = await openBoard(browser, data(), { port:freePortSync() });
    const flushed = async () => { await h.flush(page); return store.current.data.orders; };

    // ---- 1. 算法：小计四舍五入到分，坏数据不进来，读几次都一样 ----
    const math = await page.evaluate(() => ({
      cents:[[3, 0.335], [7, 1.115], [1, 1.005], [120, 3.2], [2, -10]].map(([qty, unitPrice]) => orderItemAmount({ qty, unitPrice })),
      open:orderItemAmount({ qty:2, unitPrice:null }),
      total:orderItemsTotal([{ qty:3, unitPrice:0.1 }, { qty:3, unitPrice:0.2 }, { qty:null, unitPrice:5 }]),
      clean:normalizeOrderItems([null, 'x', {}, { unit:'pcs' }, { name:' a \n b ', qty:'2', unitPrice:'1.23456', hs:1 }, { name:'c', qty:-1, unitPrice:'abc' }]),
      twice:(() => { const once = normalizeOrderItems([{ unitPrice:'3', name:'z', hs:1 }]); return JSON.stringify(once) === JSON.stringify(normalizeOrderItems(once)); })(),
      junk:[orderItemsFromJson('{bad'), orderItemsFromJson(''), orderItemsFromJson('"x"'), normalizeOrderItems('x')]
    }));
    assert.deepEqual(math.cents, [1.01, 7.81, 1.01, 384, -20]);
    assert.equal(math.open, null);
    assert.deepEqual(math.total, { total:0.9, missing:1 });
    assert.deepEqual(math.clean, [{ name:'a b', spec:'', qty:2, unit:'', unitPrice:1.2346, hs:1 }, { name:'c', spec:'', qty:null, unit:'', unitPrice:null }]);
    assert.equal(math.twice, true);
    assert.deepEqual(math.junk, [[], [], [], []]);

    // ---- 2. 新建订单 ----
    await page.evaluate(() => openOrder(''));
    await page.waitForFunction(() => document.activeElement?.id === 'pasteAssistInput');
    assert.equal(await page.locator(`${form} section[data-more="items"]`).isVisible(), false, 'folded until asked for');
    await page.locator(`${form} [name="client"]`).fill('New Item Buyer');
    await page.keyboard.press('Escape');
    await page.locator(`${form} [name="amount"]`).fill('900');
    await h.click(page, `${form} [data-order-more="items"]`, '＋订单明细');
    await page.waitForFunction(() => document.activeElement?.dataset.itemField === 'name');
    assert.equal(await page.locator(`${form} [data-order-more="items"]`).isVisible(), false);
    assert.equal(await page.locator(`${form} .order-item`).count(), 1, 'one row ready to fill');
    assert.equal(await foot(page, form), '');
    await page.keyboard.type('Lace wig');
    await cell(page, form, 'qty').fill('5');
    assert.equal(await foot(page, form), '明细合计 $0.00 有 1 项没填数量或单价，先不和订单金额比');
    await cell(page, form, 'unitPrice').fill('120');
    assert.equal(await page.locator(`${form} [data-item-amount]`).first().innerText(), '$600.00');
    assert.equal(await foot(page, form), '明细合计 $600.00 比订单金额少 $300.00 用明细合计');
    // 回车加一行，不提交表单。
    await cell(page, form, 'unitPrice').press('Enter');
    assert.equal(await page.locator(`${form} .order-item`).count(), 2);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.itemField), 'name');
    await page.keyboard.type('Clip-in set');
    await cell(page, form, 'qty', 1).fill('10');
    await cell(page, form, 'unitPrice', 1).fill('33.5');
    assert.equal(await page.locator(`${form} [name="amount"]`).inputValue(), '900', 'the order amount never follows by itself');
    assert.match(await page.locator('#modalSummary').innerText(), /订单明细\s*2 项/);
    // 刚打完单价直接点按钮：失焦不能把按钮换掉。
    await h.click(page, `${form} [data-items-use-total]`, '用明细合计');
    assert.equal(await page.locator(`${form} [name="amount"]`).inputValue(), '935');
    assert.equal(await foot(page, form), '明细合计 $935.00 和订单金额一样');
    await h.click(page, '#orderSaveBtn', '保存订单');
    await page.waitForFunction(() => !document.getElementById('orderModal').classList.contains('open'));
    let saved = (await flushed()).find(item => item.client === 'New Item Buyer');
    assert.equal(saved.amount, 935);
    assert.deepEqual(saved.items, [{ name:'Lace wig', spec:'', qty:5, unit:'', unitPrice:120 }, { name:'Clip-in set', spec:'', qty:10, unit:'', unitPrice:33.5 }]);
    // 再开一张新单：上一张的明细不能还在。
    await page.evaluate(() => openOrder(''));
    assert.equal(await page.locator(`${form} [name="itemsJson"]`).inputValue(), '');
    assert.equal(await page.locator(`${form} .order-item`).count(), 0);
    await page.evaluate(() => closeOrder());

    // ---- 3. 抽屉 ----
    await h.clearToasts(page);
    await h.openDrawer(page, '1');
    assert.equal(await page.locator(`${drawer} .order-item`).count(), 2);
    assert.equal(await foot(page, drawer), '明细合计 $935.00 比订单金额少 $65.00 用明细合计');
    assert.equal(await page.evaluate(() => uiDetailUnsaved()), false, 'opening is not a change');
    await cell(page, drawer, 'unitPrice').fill('130');
    assert.equal(await page.evaluate(() => uiDetailUnsaved()), true);
    // 就地重画（补运单号、改阶段后都会走到）：没保存的明细还在。
    await page.evaluate(() => openOrderDetail('1'));
    assert.equal(await cell(page, drawer, 'unitPrice').inputValue(), '130');
    assert.equal(await page.evaluate(() => uiDetailUnsaved()), true);
    await h.click(page, page.locator(`${drawer} [data-item-remove]`).nth(1), '删除这一行');
    await h.click(page, `${drawer} [data-items-add="shipping"]`, '＋运费');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.itemField), 'unitPrice', 'only the price is left to fill');
    await page.keyboard.type('45');
    assert.equal(await foot(page, drawer), '明细合计 $695.00 比订单金额少 $305.00 用明细合计');
    await h.click(page, '#detailSaveBtn', '保存');
    await page.waitForFunction(() => state.orders.find(item => item.id === '1').items[0].unitPrice === 130 && !document.getElementById('orderDetailBody').dataset.saving);
    saved = (await flushed()).find(item => item.id === '1');
    assert.deepEqual(saved.items, [{ ...wig, unitPrice:130, hsCode:'6704' }, { name:'Shipping', spec:'', qty:1, unit:'', unitPrice:45 }], 'fields the page does not know stay');
    assert.equal(saved.amount, 1000);
    assert.equal(saved.paidAmount, 300);
    assert.match(saved.logs[0].text, /订单明细：2 项 935 USD → 2 项 695 USD/);
    // 只改规格：项数、合计都没变，也留一条看得懂的记录。
    await cell(page, drawer, 'spec').fill('24 inch');
    await h.click(page, '#detailSaveBtn', '保存');
    await page.waitForFunction(() => state.orders.find(item => item.id === '1').items[0].spec === '24 inch' && !document.getElementById('orderDetailBody').dataset.saving);
    assert.match((await order1(page, '1')).logs[0].text, /订单明细：改了品名或规格（2 项 695 USD）/);
    // 抽屉里「用明细合计」改的是「收款」页的订单金额，待收跟着变，保存才算数。
    await h.clearToasts(page);
    await h.click(page, `${drawer} [data-items-use-total]`, '用明细合计');
    assert.equal(await page.locator(`${drawer} [data-dedit="amount"]`).inputValue(), '695');
    assert.equal(await foot(page, drawer), '明细合计 $695.00 和订单金额一样');
    await h.click(page, '#detailSaveBtn', '保存');
    await page.waitForFunction(() => state.orders.find(item => item.id === '1').amount === 695 && !document.getElementById('orderDetailBody').dataset.saving);

    // ---- 4. 没有明细的单：改备注照常保存，不多出字段；删光也一样 ----
    await h.openDrawer(page, '2');
    await page.locator(`${drawer} [data-dedit="note"]`).fill('only a note');
    await h.click(page, '#detailSaveBtn', '保存');
    await page.waitForFunction(() => state.orders.find(item => item.id === '2').note === 'only a note' && !document.getElementById('orderDetailBody').dataset.saving);
    saved = (await flushed()).find(item => item.id === '2');
    assert.equal('items' in saved, false);
    assert.doesNotMatch(saved.logs[0].text, /明细/);

    // ---- 5. 复制带明细；搜得到；已删除的单只能看 ----
    await page.evaluate(() => { closeOrderDetail(); editingId = '1'; duplicateOrder(); });
    assert.equal(await page.locator(`${form} .order-item`).count(), 2, 'the copy opens with the items');
    await page.evaluate(() => closeOrder());
    const copy = await page.evaluate(() => state.orders.find(item => item.client === 'Item Buyer 1' && item.id !== '1').items);
    assert.deepEqual(copy.map(item => item.name), ['Lace wig', 'Shipping']);
    assert.equal(await page.evaluate(() => orderSearchText(state.orders.find(item => item.id === '1')).includes('24 inch')), true);
    await page.evaluate(() => openOrderDetail('3'));
    assert.equal(await page.locator(`${drawer} [data-items-editor]`).count(), 0);
    assert.match((await page.locator(`${drawer} [data-detail-order-items]`).innerText()).replace(/\s+/g, ' '), /Lace wig 22 inch 5 pcs × \$120\.00 \$600\.00 Gift 1 明细合计（1 项没填全） \$600\.00/);
    await page.evaluate(() => closeOrderDetail());

    // ---- 6. 粘贴识别：新单直接填进去并展开；已有别的明细先问；「一起确认」也带过去 ----
    const pasted = 'Lace wig 22 inch × 2 @ $100\nLash tray 10 boxes @ $5 each\nShipping: $20\nTotal $270 USD';
    await page.evaluate(() => openOrder(''));
    await page.evaluate(text => fillOrderFieldsFromPaste(analyzePasteText(text).extracted), pasted);
    assert.equal(await page.locator(`${form} section[data-more="items"]`).isVisible(), true);
    assert.equal(await page.locator(`${form} .order-item`).count(), 3);
    assert.equal(await foot(page, form), '明细合计 $270.00 和订单金额一样');
    const asked = page.evaluate(() => fillOrderFieldsFromPaste({ itemsJson:orderItemsJson([{ name:'Other', qty:1, unitPrice:9 }]) }));
    await page.waitForFunction(() => document.getElementById('confirmModal').classList.contains('open'));
    assert.match((await page.locator('#confirmModal').innerText()).replace(/\s+/g, ' '), /订单明细 3 项 · 合计 270.*1 项 · 合计 9/);
    await page.keyboard.press('Escape');
    assert.equal(await asked, false);
    assert.equal(await page.locator(`${form} .order-item`).count(), 3, 'cancel changes nothing');
    await page.evaluate(() => closeOrder());
    await page.evaluate(text => openCombinedCustomerOrderModal({ customerFields:{ name:'Combined Buyer' }, orderFields:orderFieldsFromCombinedPaste(text, { name:'Combined Buyer' }) }), pasted);
    assert.equal(await page.locator('#combinedOrderForm .order-item').count(), 3);
    await h.click(page, '#combinedSaveBtn', '保存客户和订单');
    await page.waitForFunction(() => state.orders.some(item => item.client === 'Combined Buyer'));
    assert.equal(await page.evaluate(() => state.orders.find(item => item.client === 'Combined Buyer').items.length), 3);
    await page.waitForFunction(() => !document.getElementById('combinedCustomerOrderModal').classList.contains('open'));
    await page.evaluate(() => openCombinedCustomerOrderModal({ customerFields:{ name:'Next Buyer' }, orderFields:{ amount:5 } }));
    assert.equal(await page.locator('#combinedOrderForm [name="itemsJson"]').inputValue(), '', 'nothing left from the order before');
    assert.equal(await page.locator('#combinedOrderForm section[data-more="items"]').isVisible(), false);
    await page.evaluate(() => closeCombinedCustomerOrderModal());

    // AI 给的：数量、单价是字也认；一样都没写数量和单价就不当明细，仍在订单详情里；AI 没给时不拿本机猜的顶上。
    const ai = await page.evaluate(() => {
      const read = items => normalizeAiExtractedFields({ amount:600, items }).itemsJson;
      return {
        items:JSON.parse(read([{ name:' Lace wig ', spec:'22 inch', qty:'5', unit:'pcs', unitPrice:'$1,120.50' }, { name:'Free gift' }, { qty:2 }])),
        prices:['0.335', '€3,20', '1.280,50', '1.280', '1,200', 3.125].map(unitPrice => JSON.parse(read([{ name:'a', qty:1, unitPrice }]))[0].unitPrice),
        none:[undefined, null, 'wig', {}, [], ['wig'], [null], [{ name:'wig' }]].map(read).filter(Boolean),
        merged:mergeAiPasteAnalysis({ extracted:{ itemsJson:'[{"name":"local"}]' }, clientMatches:[] }, { amount:600 }, 'x').extracted.itemsJson,
        prompt:aiOrderPrompt('x').includes('"unitPrice"')
      };
    });
    assert.deepEqual(ai.items, [{ name:'Lace wig', spec:'22 inch', qty:5, unit:'pcs', unitPrice:1120.5 }, { name:'Free gift', spec:'', qty:null, unit:'', unitPrice:null }]);
    assert.deepEqual(ai.prices, [0.335, 3.2, 1280.5, null, 1200, 3.125]);
    assert.deepEqual([ai.none, ai.merged, ai.prompt], [[], undefined, true]);

    // 两个窗口都改了同一张单的明细：问的那一行写得出两边各是什么，不是一段 JSON。
    assert.equal(await page.evaluate(() => macConflictLine({ path:['orders', '1', 'order', 'items'], mine:[{ name:'Lace wig', qty:2, unitPrice:120 }], theirs:undefined })),
      `订单 ${(await order1(page, '1')).num} · 订单明细：那边「没有」/ 你的「Lace wig 2 × 120」`);

    // ---- 7. 导出：一样货一行 ----
    const sheet = await page.evaluate(() => exportSheetTable('items', { orders:state.orders.filter(item => item.id === '1') }).rows);
    assert.deepEqual(sheet[0], ['订单号', '客户', '创建日期', '品名', '规格', '数量', '单位', '单价', '小计', '币种']);
    assert.deepEqual(sheet[1].filter((_, index) => index !== 2), ['IT-1', 'Item Buyer 1', 'Lace wig', '24 inch', 5, 'pcs', 130, 650, 'USD']);
    await page.evaluate(() => {
      window.__exports = [];
      window.download = async (name, content) => { window.__exports.push(base64FromBytes(content)); return true; };
      openExportModal();
    });
    assert.equal(await page.locator('#exportSheets [data-export-sheet="items"] [data-export-pick]').isChecked(), false, 'optional');
    await h.click(page, '#exportSheets [data-export-sheet="items"] .export-sheet-head .pick-check', '订单明细');
    await h.click(page, '#exportGoBtn', '导出表格');
    await page.waitForFunction(() => window.__exports.length === 1);
    const book = readXlsx(await page.evaluate(() => window.__exports[0]));
    assert.equal(book['订单明细'].length, 1 + (await page.evaluate(() => state.orders.reduce((sum, item) => sum + (item.items || []).length, 0))));

    // ---- 8. 藏起金额：小计、合计、单价都盖住，存下去的还是真数 ----
    await h.click(page, '#amountsBtn', '藏起金额');
    await h.openDrawer(page, '1');
    assert.doesNotMatch(await page.locator(`${drawer} .order-items`).innerText(), /\d{2,}\.\d|\$\d/);
    assert.equal(await cell(page, drawer, 'unitPrice').evaluate(el => getComputedStyle(el).webkitTextSecurity), 'disc');
    await cell(page, drawer, 'qty').fill('6');
    await h.click(page, '#detailSaveBtn', '保存');
    await page.waitForFunction(() => state.orders.find(item => item.id === '1').items[0].qty === 6 && !document.getElementById('orderDetailBody').dataset.saving);
    assert.match((await order1(page, '1')).logs[0].text, /2 项 695 USD → 2 项 825 USD/);
    assert.doesNotMatch(await page.locator(`${drawer} .detail-timeline`).textContent(), /695|825/, 'hidden in the log on screen');

    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
    await context.close();
    console.log('Order items UI passed: rows, totals, 用明细合计, drawer, paste, copy, search, export, hidden amounts.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
