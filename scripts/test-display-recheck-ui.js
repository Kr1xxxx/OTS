#!/usr/bin/env node
// 2026-12-31 全站复检修掉的几种显示毛病（真实页面，数据是编的）：
// - 「A · B · C」写不下时整项收起或在两项之间折行，不留半截字；
// - 单号、运单号、标签放得下就写全，「物流异常」不被长单号挤掉；
// - 数和字对得上：导出弹窗每样都有数，还有待收就不写 100%；
// - 等分的格子按实际几格分，同一行的东西右边对齐，按钮上没有「…」。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, base, day } = require('./helpers/board-page');

const ups = n => `1Z999AA1012345${String(6780 + n)}`;
const orders = [
  { ...base, id:'long', num:'280000000000001234', client:'Aria', stage:'shipment', orderType:'定金订单', amount:22310.8, depositAmount:6693.24, paidAmount:6693.24, createdAt:day(1), updated:`${day(1)} 10:00`,
    shipments:[{ carrier:'UPS', trackingNumber:ups(1), status:'异常', shippedAt:day(1) }, { carrier:'FedEx', trackingNumber:'774581000008', status:'运输中', shippedAt:day(1) }], logisticsStatus:'异常' },
  { ...base, id:'short', num:'K10102', client:'Aria', stage:'shipment', orderType:'全款订单', amount:480, paidAmount:480, createdAt:day(1), updated:`${day(1)} 10:00`,
    shipments:[{ carrier:'UPS', trackingNumber:ups(2), status:'运输中', shippedAt:day(1) }], logisticsStatus:'运输中' },
  // 只差 120 没收：99.46%，四舍五入到整数后再进一位就成了 100%。
  { ...base, id:'almost', num:'K10103', client:'Nova Beauty', stage:'done', orderType:'定金订单', amount:44622, depositAmount:13386.6, paidAmount:44502, createdAt:day(1), updated:`${day(1)} 10:00`,
    items:[{ name:'Lace wig', spec:'24 inch', qty:12, unit:'pcs', unitPrice:86.5 }, { name:'Shipping', spec:'', qty:1, unit:'', unitPrice:242.5 }] },
  // 两批都签收了；加急，15 位单号。
  { ...base, id:'both', num:'TA2026120800123', client:'Aria', stage:'shipment', urgentOrder:true, orderType:'全款订单', amount:480, paidAmount:480, createdAt:day(1), updated:`${day(1)} 10:00`,
    shipments:[{ carrier:'DHL', trackingNumber:'1234567892', status:'已签收', shippedAt:day(1) }, { carrier:'DHL', trackingNumber:'1234567893', status:'已签收', shippedAt:day(1) }], logisticsStatus:'已签收' },
  { ...base, id:'bare', num:'280000000000001299', client:'Aria', country:'🇬🇧 英国 United Kingdom', stage:'production', urgentOrder:true, orderType:'全款订单', amount:480, paidAmount:480, createdAt:day(1), updated:`${day(1)} 10:00` },
  // 成交的单收齐了，另有一张报价没收。
  { ...base, id:'closed', num:'K10104', client:'Coral Lash', stage:'done', orderType:'全款订单', amount:500, paidAmount:500, createdAt:day(1), updated:`${day(1)} 10:00` },
  { ...base, id:'open-quote', num:'K10105', client:'Coral Lash', stage:'quote', orderType:'定金订单', amount:1000, depositAmount:300, paidAmount:0, createdAt:day(1), updated:`${day(1)} 10:00` }
];
const customers = {
  'Coral Lash':{ id:'c3', client:'Coral Lash', country:'🇺🇸 美国 United States', currency:'USD' },
  Aria:{ id:'c1', client:'Aria', country:'🇬🇧 英国 United Kingdom', currency:'USD' },
  'Nova Beauty':{ id:'c2', client:'Nova Beauty', country:'🇺🇸 美国 United States', currency:'USD' }
};
for (const order of orders) order.customerId = customers[order.client].id;

// 一段 .meta-bits 里看得见的每一项都是完整的：没有露出一半的，也没有被自己的省略号截掉的。
const brokenBits = selector => [...document.querySelectorAll(`${selector} .meta-bits`)].filter(el => el.getClientRects().length).flatMap(el => {
  const box = el.getBoundingClientRect();
  return [...el.querySelectorAll('.meta-bit')].filter(bit => {
    const at = bit.getBoundingClientRect();
    if (at.top >= box.bottom - 2) return false;
    return at.bottom > box.bottom + 3 || at.right > box.right + 1 || bit.scrollWidth > bit.clientWidth + 1;
  }).map(bit => bit.textContent);
});

(async () => {
  const browser = await launchBrowser();
  try {
    for (const [width, height] of [[1600, 1000], [1333, 800]]) {
      const at = `${width}×${height}`;
      const { page, context, errors } = await openBoard(browser, { orders, customers }, { port:47966, width, height });
      await page.evaluate(() => document.fonts.ready);

      // 看板：18 位单号旁边的「物流异常」整个看得见。
      const pill = await page.evaluate(() => {
        const row = document.querySelector('#pipeline .board-card[data-id="long"] .oc-r1');
        const [box, tag] = [row, row.querySelector('.oc-pill')].map(el => el.getBoundingClientRect());
        return { text:row.querySelector('.oc-pill').textContent, whole:tag.bottom <= box.bottom + 1 && tag.right <= box.right + 1 };
      });
      assert.deepEqual(pill, { text:'物流异常', whole:true }, `${at}: a long order number does not push the exception label out of the card`);
      const urgent = await page.evaluate(() => {
        const row = document.querySelector('#pipeline .board-card[data-id="both"] .oc-r1'), num = row.querySelector('.oc-num'), tag = row.querySelector('.oc-pill');
        // 还没填运单号的那种（没有 ✓）：18 位的单号也写得全。
        const bare = document.querySelector('#pipeline .board-card[data-id="bare"] .oc-num');
        return { bareCut:bare.scrollWidth > bare.clientWidth, text:tag.textContent, shown:tag.getBoundingClientRect().bottom <= row.getBoundingClientRect().bottom + 1, cut:num.scrollWidth > num.clientWidth };
      });
      assert.deepEqual(urgent, { bareCut:false, text:'加急', shown:true, cut:false }, `${at}: a short label leaves a 15-digit number whole`);

      // 工作台待办：第二行看得见的都是整项，事由一直在。
      await page.waitForSelector('#taskList .task-sub .meta-bit');
      assert.deepEqual(await page.evaluate(brokenBits, '#taskList .task-sub'), [], `${at}: no half words in the to-do rows`);
      const lines = await page.evaluate(() => [...document.querySelectorAll('#taskList .task-sub')].map(el => Math.round(el.getBoundingClientRect().height)));
      assert.ok(lines.every(height => height <= 22), `${at}: a to-do row keeps one line of details (${lines})`);

      // 日历当天抽屉：折行，一项都不少。
      await page.evaluate(() => { setPage('calendar'); openCalendarTaskDrawer(datePickerToday()); });
      await page.waitForSelector('#calendarTaskDrawer.open .task-sub .meta-bit');
      const hidden = await page.evaluate(() => [...document.querySelectorAll('#calendarTaskDrawer .task-sub')].flatMap(el => {
        const box = el.getBoundingClientRect();
        return [...el.querySelectorAll('.meta-bit')].filter(bit => bit.getBoundingClientRect().bottom > box.bottom + 2).map(bit => bit.textContent);
      }));
      assert.deepEqual(hidden, [], `${at}: the day drawer shows every detail`);
      await page.evaluate(() => closeCalendarTaskDrawer());

      // 订单列表：运单号写全，状态后面是承运商和批数。
      await page.evaluate(() => setPage('order-list'));
      await page.waitForSelector('.order-table tbody .order-table-logistics .meta-bit');
      const list = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.order-table tbody tr')].map(row => {
        const sub = row.querySelector('.order-table-logistics .order-table-sub');
        const num = row.querySelector('.order-num');
        return [row.dataset.orderListId, { status:row.querySelector('.order-table-logistics strong').textContent, tracking:sub.textContent, cut:sub.scrollWidth > sub.clientWidth, numLines:Math.round(num.getBoundingClientRect().height / 18), numOut:num.scrollWidth > num.clientWidth + 1 || num.getBoundingClientRect().right > num.closest('td').getBoundingClientRect().right }];
      })));
      assert.deepEqual([list.short.status, list.short.tracking, list.short.cut], ['运输中 · UPS', ups(2), false], `${at}: the whole UPS number is readable`);
      assert.equal(list.long.cut, false, `${at}: the first parcel's number is whole too`);
      assert.deepEqual([list.long.numOut, list.both.numOut], [false, false], `${at}: a long order number wraps instead of running under the customer column`);
      if (width === 1600) {
        assert.equal(list.long.numLines, 1, 'the number column is as wide as the longest number when there is room');
        const bars = await page.evaluate(() => [...document.querySelectorAll('.order-table-due-line')].filter(due => {
          const bar = due.parentElement.querySelector('.order-table-paybar').getBoundingClientRect();
          return bar.top > due.getBoundingClientRect().bottom - 2;
        }).map(due => due.textContent));
        assert.deepEqual(bars, [], 'the payment bar stands beside every open balance');
      }
      assert.deepEqual(await page.evaluate(brokenBits, '.order-table-logistics'), [], `${at}: no half words in the shipping column`);

      assert.equal(list.both.status, '已签收 · DHL · 2 批', `${at}: the number of parcels is written once`);
      if (width === 1600) {
        // 1341–1440 的窗口金额列不比再窄一点的窗口更挤；很宽的窗口里多出来的宽度各列都分，不全堆在客户列。
        const columns = () => page.evaluate(() => Object.fromEntries(['customer', 'product', 'money', 'logistics'].map(name => [name, document.querySelector(`.order-table th.col-${name}`).getBoundingClientRect().width])));
        await page.setViewportSize({ width:1400, height:900 });
        const narrow = await columns();
        assert.ok(narrow.money >= 138 && narrow.logistics >= 150, `money and shipping have their room at 1400 (${JSON.stringify(narrow)})`);
        await page.setViewportSize({ width, height });
        const normal = await columns();
        await page.setViewportSize({ width:2133, height:1200 });
        const wide = await columns();
        for (const name of ['product', 'money', 'logistics']) assert.ok(wide[name] >= normal[name] + 50, `${name} takes part of the extra width (${normal[name]} to ${wide[name]})`);
        assert.ok(wide.customer < normal.customer + 260, `the customer column does not take it all (${normal.customer} to ${wide.customer})`);
        await page.setViewportSize({ width, height });
      }

      // 任务页：右上角的切换和页面右边对齐。
      await page.evaluate(() => setPage('my-tasks'));
      const edge = await page.evaluate(() => {
        const right = selector => document.querySelector(selector).getBoundingClientRect().right;
        return right('#page-my-tasks .order-list-page-head') - right('#myTaskView');
      });
      assert.ok(Math.abs(edge) <= 1, `${at}: the task page's view switch ends at the page edge (${edge}px off)`);

      // 抽屉：几段就几等分，最后一段到头。
      for (const [id, steps] of [['short', 4], ['long', 5]]) {
        await page.evaluate(id => openOrderDetail(id, { tab:'logistics' }), id);
        await page.waitForFunction(steps => document.querySelectorAll('#detailStageBar button').length === steps, steps);
        const gap = await page.evaluate(() => document.querySelector('#detailStageBar').getBoundingClientRect().right - document.querySelector('#detailStageBar button:last-child').getBoundingClientRect().right);
        assert.ok(Math.abs(gap) <= 1, `${at}: ${steps} steps fill the bar (${gap}px left over)`);
      }
      assert.equal(await page.evaluate(() => document.querySelector('#orderDetailDrawer .detail-ship-summary').textContent.match(/2 批/g).length), 1, 'the summary says how many parcels once');
      await page.evaluate(() => openOrderDetail('both', { tab:'logistics' }));
      await page.waitForFunction(() => document.querySelector('#orderDetailDrawer .detail-ship-summary .ship-pill')?.textContent === '已签收');
      assert.doesNotMatch(await page.locator('#orderDetailDrawer .detail-ship-summary').textContent(), /批/, 'the title already says how many parcels');
      await page.evaluate(() => closeOrderDetail());

      // 客户档案：还差 120，不写 100%。
      assert.deepEqual(await page.evaluate(() => [paidPercent(44502, 44622), paidPercent(100, 100), paidPercent(99.999, 100), paidPercent(0, 100), paidPercent(5, 0)]), [99, 100, 100, 0, 0]);
      await page.evaluate(() => openCustomerModal('Nova Beauty'));
      await page.waitForSelector('#customerProfileMetrics .customer-metric-card');
      assert.match(await page.locator('#customerProfileMetrics').textContent(), /99% 已收/);
      await page.evaluate(() => closeCustomerModal());
      await page.evaluate(() => openCustomerModal('Coral Lash'));
      await page.waitForFunction(() => /1,000/.test(document.querySelector('#customerProfileMetrics').textContent));
      assert.match(await page.locator('#customerProfileMetrics').textContent(), /成交额已收 100%/, 'with an open quote beside it the share names what it is a share of');
      await page.evaluate(() => closeCustomerModal());

      // 导出弹窗：每样东西后面的数就是导出来的行数。
      await page.evaluate(() => openExportModal());
      const counts = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#exportSheets [data-export-sheet]')].map(el => [el.dataset.exportSheet, el.querySelector('.pick-count').textContent])));
      const rows = await page.evaluate(() => Object.fromEntries(exportSheetIds.map(id => [id, `${exportSheetTable(id).rows.length - 1} ${exportSheets[id].unit}`])));
      assert.deepEqual(counts, rows, 'the export dialog counts what it writes');
      assert.equal(counts.items, '2 项');
      await page.evaluate(() => closeExportModal());

      // 新建订单：三选一的「部分收到」放得下。
      await page.evaluate(() => openOrder());
      await page.waitForSelector('#orderModal.open .binary-segment .binary-option');
      const cut = await page.evaluate(() => [...document.querySelectorAll('#orderModal .binary-option')].filter(el => el.getClientRects().length && el.scrollWidth > el.clientWidth).map(el => el.textContent));
      assert.deepEqual(cut, [], `${at}: no choice in the order dialog is cut`);

      // 写死在页面上的按钮、下拉和提示字里没有「…」（「正在…」「读取中…」这类进度不算）。
      const dots = await page.evaluate(() => [...document.querySelectorAll('button, option, input[placeholder]')].map(el => (el.placeholder || el.textContent).trim()).filter(text => /…$/.test(text) && !/正在|中…$/.test(text)));
      assert.deepEqual(dots, [], 'no leftover … on buttons and placeholders');
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('Display recheck UI passed: whole details, numbers and labels, counts that match, even steps and aligned edges at 1600 and 1333 px.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
