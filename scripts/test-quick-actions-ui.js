const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { h } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

// Everyday actions in one step: the new-order modal folds 附件 / 交期 / 物流 / 备注 behind chips (editing
// shows all), cards / the context menu / list rows offer 收齐尾款 and 推进到下一阶段 (with undo),
// entering 已发货 without a tracking number shows a small non-blocking card to add one, tasks
// open the drawer on the matching tab, and repurchase reminders can be postponed
// 7 / 30 days or turned into a new order.
(async () => {
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage({viewport:{width:1440,height:920}});
    const stamp = daysAgo => { const d = new Date(); d.setDate(d.getDate()-daysAgo); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
    const base = {currency:'USD',logisticsStatus:'未发货',productType:'假发',orderType:'定金订单',country:'🇺🇸 美国 United States',logs:[]};
    const orders = [
      {...base,id:'o-bal',num:'K1',client:'Alice',amount:1000,paidAmount:300,stage:'balance',createdAt:stamp(1),updated:`${stamp(1)} 09:00`},
      {...base,id:'o-prod',num:'K2',client:'Bob',amount:500,paidAmount:500,stage:'production',createdAt:stamp(1),updated:`${stamp(1)} 09:00`},
      {...base,id:'o-ship',num:'K3',client:'Carl',amount:800,paidAmount:800,stage:'shipment',logisticsStatus:'已发货',shippedAt:stamp(40),createdAt:stamp(45),updated:`${stamp(40)} 09:00`}
    ];
    const customers = {Carl:{client:'Carl',repurchaseCycle:30}};
    let stored = {app:'trade-order-system',data:{orders,customers,doneTasks:{},demoCleared:true,demoCustomersCleared:true},revision:0};
    const errors = [];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/trade-order-system.html') return route.fulfill({contentType:'text/html',body:html});
      let response = {ok:true};
      if (pathname === '/api/data') response = stored;
      if (pathname === '/api/health') response = {ok:true,storageMode:'sqlite',counts:{orders:3},backups:{sqliteCount:0}};
      if (pathname === '/api/ecb-rates') response = {ok:true,rates:[]};
      if (pathname === '/api/save') { stored = {...route.request().postDataJSON().state,revision:stored.revision+1}; response = {ok:true,revision:stored.revision,backup:{ok:true,skipped:true}}; }
      return route.fulfill({json:response});
    });
    await page.goto('http://127.0.0.1:47999/trade-order-system.html');
    await page.waitForFunction(()=>window.pendingSaveStatus?.().loaded);
    const order = id => page.evaluate(id=>{ const o = state.orders.find(x=>x.id===id); return {stage:o.stage,paidAmount:o.paidAmount,trackingNumber:o.trackingNumber||'',carrier:o.carrier||'',logisticsStatus:o.logisticsStatus,log:(o.logs[0]||{}).text||''}; }, id);
    // Wait for open / close animations to finish (it used to wait a fixed 250 ms).
    const settle = () => h.quiet(page);

    // New order: three columns, no step nav; 附件 / 交期 / 物流 / 备注 are folded behind one chip each, and a chip opens only its own section.
    // Editing shows every section and no chips.
    await page.evaluate(()=>openOrder(''));
    await page.waitForFunction(()=>document.getElementById('orderModal').classList.contains('open'));
    const visible = sel => page.evaluate(sel=>{ const el = document.querySelector(sel); return !!el && el.offsetParent!==null; }, sel);
    assert.equal(await page.locator('#orderModal .mnav').count(),0,'the order modal has no step nav');
    assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('#orderModal .order-body > *')].map(el=>el.getAttribute('aria-label') || el.className)),['粘贴识别','modal-body order-main','订单预览']);
    assert.equal(await visible('#orderForm [name="amount"]'),true);
    assert.equal(await visible('#orderForm [name="orderDetail"]'),true,'订单详情 is on the first screen');
    assert.equal(await visible('#orderForm [name="note"]'),false,'备注 is folded for a new order');
    assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('#orderForm [data-order-more]')].filter(el=>el.offsetParent!==null).map(el=>el.textContent.trim())),['＋订单明细','附件 / 凭证','交期要求','物流信息','订单备注']);
    await page.locator('#orderForm [data-order-more="note"]').click();
    await page.waitForFunction(()=>document.querySelector('#orderForm [name="note"]').offsetParent!==null);
    assert.equal(await visible('#orderForm [name="customerRequiredDate"]'),false,'opening 备注 leaves 交期 folded');
    assert.equal(await visible('#orderForm [data-order-more="note"]'),false,'an opened section loses its chip');
    assert.equal(await visible('#orderForm [data-order-more="deadline"]'),true);
    for (const name of ['attachments','deadline','shipment']) await page.locator(`#orderForm [data-order-more="${name}"]`).click();
    assert.equal(await visible('#orderForm .order-more-toggle'),false,'no chips left once everything is open');
    await page.evaluate(()=>closeOrder());
    await page.evaluate(()=>openOrder('o-bal'));
    await page.waitForFunction(()=>document.getElementById('orderModal').classList.contains('open'));
    assert.equal(await page.evaluate(()=>document.getElementById('orderForm').classList.contains('order-compact')),false,'editing an order shows every section');
    assert.equal(await visible('#orderForm [name="note"]'),true);
    assert.equal(await visible('#orderForm .order-more-toggle'),false);
    await page.evaluate(()=>closeOrder());

    // Card hover: 收齐 marks the balance paid and the order stays in 待发货 (goods are ready, not back to 生产中);
    // undo restores it. The advance button names the next board column.
    await page.evaluate(()=>setPage('dashboard'));
    const card = page.locator('.board-card[data-id="o-bal"]');
    await card.hover();
    assert.deepEqual(await card.locator('.oc-act').allTextContents(),['收齐','已发货']);
    const paidBtn = await card.locator('[data-quick="paid"]').boundingBox();
    await page.mouse.click(paidBtn.x+paidBtn.width/2,paidBtn.y+paidBtn.height/2);
    // 带「撤销」的提示只留 6 秒，忙的 macOS CI 上下面的 settle() 和几次读数据就能用完（2027-01-01 #318 test-macos 红过）。
    // 和用户把鼠标停在提示上一样先留住它，下面照样点它的「撤销」。
    await h.waitToast(page,'已收齐');
    await h.holdToast(page,'已收齐');
    await settle();
    let o = await order('o-bal');
    assert.equal(o.paidAmount,1000);
    assert.equal(o.stage,'balance','收齐 in 待发货 keeps the stage');
    assert.match(o.log,/收齐尾款/);
    assert.equal(await page.evaluate(()=>document.getElementById('orderDetailDrawer').classList.contains('open')),false,'a quick action must not open the drawer');
    await page.locator('.toast-undo').first().click();
    await settle();
    o = await order('o-bal');
    assert.equal(o.paidAmount,300,'undo should restore the paid amount');
    assert.equal(o.stage,'balance','undo should keep the stage');

    // Context menu carries the same two actions; 推进 from 待发货 goes to 已发货 (the next board column).
    await page.locator('.board-card[data-id="o-bal"]').click({button:'right'});
    const menu = await page.locator('.board-menu [role=menuitem]').allTextContents();
    assert.ok(menu.some(t=>/收齐尾款/.test(t)) && menu.some(t=>/推进到已发货/.test(t)),`menu lacks quick actions: ${menu.join('|')}`);
    await page.locator('.board-menu [data-board-menu="advance"]').click();
    await settle();
    assert.equal((await order('o-bal')).stage,'shipment');
    await page.locator('#trackingQuickCard [data-track-skip]').click();
    await page.waitForFunction(()=>!document.getElementById('trackingQuickCard'));

    // Advancing 生产中 → 已发货 without a tracking number shows the small card; Enter saves it, carrier auto-detected.
    await page.evaluate(()=>quickAdvanceStage('o-prod'));
    await settle();
    assert.equal((await order('o-prod')).stage,'shipment');
    assert.equal(await page.locator('#trackingQuickCard').count(),1,'tracking card should appear after entering 已发货');
    assert.equal(await page.evaluate(()=>document.querySelector('.modal-backdrop.open')),null,'the tracking card must not be a blocking modal');
    await page.locator('#trackingQuickCard input').fill('1Z999AA10123456784');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>!document.getElementById('trackingQuickCard'));
    o = await order('o-prod');
    assert.equal(o.trackingNumber,'1Z999AA10123456784');
    assert.equal(o.carrier,'UPS');
    assert.equal(o.logisticsStatus,'已发货');
    assert.match(o.log,/补充运单号/);
    // 先跳过 just closes it.
    await page.evaluate(()=>{ const x = state.orders.find(i=>i.id==='o-prod'); x.trackingNumber=''; x.shipments=[]; uiTrackingQuickCard('o-prod'); });
    await page.locator('#trackingQuickCard [data-track-skip]').click();
    await page.waitForFunction(()=>!document.getElementById('trackingQuickCard'));
    assert.equal((await order('o-prod')).trackingNumber,'');

    // Order list: 操作 column offers the same quick actions and does not open the drawer.
    await page.evaluate(()=>{ const x = state.orders.find(i=>i.id==='o-bal'); x.stage='balance'; x.paidAmount=300; x.logisticsStatus='未发货'; x.shippedAt=''; delete x.paidBeforeSettle; render(); setPage('order-list'); });
    await settle();
    const rowBtn = page.locator('#orderTableBody [data-order-list-quick="advance"][data-order-list-open="o-bal"]');
    assert.equal(await rowBtn.count(),1);
    await rowBtn.click();
    await settle();
    assert.equal((await order('o-bal')).stage,'shipment');
    assert.equal(await page.evaluate(()=>document.getElementById('orderDetailDrawer').classList.contains('open')),false);
    await page.evaluate(()=>document.getElementById('trackingQuickCard')?.remove());

    // Tasks open the drawer on the matching tab; repurchase gets 推迟 / 已下单.
    await page.evaluate(()=>{ const x = state.orders.find(i=>i.id==='o-bal'); x.stage='balance'; x.paidAmount=300; x.logisticsStatus='未发货'; render(); setPage('dashboard'); });
    await settle();
    await page.locator('#taskList .task[data-task-id="payment-o-bal"] [data-task-action="open"]').click();
    await settle();
    assert.equal(await page.evaluate(()=>uiDetailTab.current),'payment','收款 task should land on the 收款 tab');
    assert.equal(await page.evaluate(()=>document.querySelector('#detailTabs [data-detail-tab-btn="payment"]').getAttribute('aria-selected')),'true');
    await page.evaluate(()=>closeOrderDetail());
    assert.equal(await page.evaluate(()=>uiNotifItems().some(i=>i.id.startsWith('task-'))),false,'tasks stay in the task list, not in notifications');

    const rep = page.locator('#taskList .task[data-task-id="repurchase-Carl"]');
    assert.equal(await rep.count(),1,'Carl is 40 days past shipping with a 30-day cycle');
    assert.deepEqual(await rep.locator('.task-action-btn').allTextContents(),['推迟 7 天','推迟 30 天','已下单']);
    await rep.locator('[data-task-action="snooze7"]').click();
    // 同上：下面要点这条提示的「撤销」，先留住它。
    await h.waitToast(page,'复购提醒推迟到');
    await h.holdToast(page,'复购提醒推迟到');
    await settle();
    assert.equal(await page.evaluate(()=>state.customers.Carl.nextFollow),stamp(-7));
    assert.equal(await page.locator('#taskList .task[data-task-id="repurchase-Carl"]').count(),0,'postponed reminder should leave the list');
    await page.locator('.toast-undo').first().click();
    await settle();
    assert.equal(await page.locator('#taskList .task[data-task-id="repurchase-Carl"]').count(),1,'undo should bring the reminder back');
    await page.locator('#taskList .task[data-task-id="repurchase-Carl"] [data-task-action="ordered"]').click();
    await settle();
    assert.equal(await page.evaluate(()=>document.getElementById('orderModal').classList.contains('open')),true,'已下单 opens a new order');
    assert.equal(await page.locator('#orderForm [name="client"]').inputValue(),'Carl');
    await page.evaluate(()=>closeOrder());

    assert.equal(errors.length,0,errors.join('\n'));
    console.log('Quick actions UI passed: compact new-order modal, card/menu/list 收齐 (待发货 stays) + 推进 in board order with undo, tracking card, task deep links, repurchase postpone / ordered.');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
