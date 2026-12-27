#!/usr/bin/env node
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { h } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

// PM review P1 batch D: 配色 / 弹窗样式 / API 检测 leave the sidebar for 设置 → 外观 / 接口状态 (the
// sidebar only shows a red dot on an API error and opens that tab), 金额统计 and 分析 are one page
// with an empty-month fallback, 生产中 / 尾款 columns carry subtitles, the Feishu checkbox remembers
// the last choice, and the settings page shows the backup dir + last backup time.
(async () => {
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage({viewport:{width:1440,height:920}});
    const ym = offset => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth()+offset); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`; };
    const last = ym(-1);
    const base = {currency:'USD',logisticsStatus:'未发货',productType:'假发',orderType:'定金订单',country:'🇺🇸 美国 United States',logs:[]};
    const orders = [
      {...base,id:'o1',num:'K1',client:'Alice',amount:1000,paidAmount:300,stage:'balance',orderMonth:last,createdAt:`${last}-05`,updated:`${last}-06 09:00`},
      {...base,id:'o2',num:'K2',client:'Bob',amount:800,paidAmount:800,stage:'production',orderMonth:last,createdAt:`${last}-07`,updated:`${last}-08 09:00`}
    ];
    let stored = {app:'trade-order-system',data:{orders,customers:{},doneTasks:{},demoCleared:true,demoCustomersCleared:true},revision:0};
    const errors = [];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/trade-order-system.html') return route.fulfill({contentType:'text/html',body:html});
      let response = {ok:true};
      if (pathname === '/api/data') response = stored;
      if (pathname === '/api/health') response = {ok:true,storageMode:'sqlite',counts:{orders:2},backups:{sqliteCount:3,lastBackupAt:Date.now()-3*3600e3,dir:'/Users/me/iCloud/OTS',isDefault:false}};
      if (pathname === '/api/ecb-rates') response = {ok:true,rates:[]};
      if (pathname === '/api/save') { stored = {...route.request().postDataJSON().state,revision:stored.revision+1}; response = {ok:true,revision:stored.revision,backup:{ok:true,skipped:true}}; }
      return route.fulfill({json:response});
    });
    const load = async () => { await page.goto('http://127.0.0.1:47999/trade-order-system.html?token=t'); await page.waitForFunction(()=>window.pendingSaveStatus?.().loaded); };
    await load();
    // Wait for open / close animations to finish (it used to wait a fixed 250 ms).
    const settle = () => h.quiet(page);

    // 1. Sidebar: no swatches / modal picker / API card; they live in settings.
    assert.equal(await page.locator('aside .accent-swatches, aside .modal-style-picker, aside .sidebar-api-card').count(),0,'sidebar must not carry 配色 / 弹窗 / API 检测 any more');
    assert.equal(await page.locator('[data-settings-panel="appearance"] .accent-swatches [data-accent-choice]').count(),6);
    // 订单弹窗只有一种样式（三栏）：设置里不再有「订单弹窗样式」那一组。
    assert.equal(await page.locator('[data-modal-style-choice]').count(),0);
    assert.equal(await page.locator('[data-settings-panel="api"] [data-api-check]').count(),3);
    assert.equal(await page.locator('#navSettingsAlert').isHidden(),true,'no red dot without an API error');
    await page.evaluate(()=>{ saveApiStatuses({dhl:{ok:false,message:'密钥无效',checkedAt:nowText()}}); renderApiStatusLights(); });
    assert.equal(await page.locator('#navSettingsAlert').isHidden(),false,'API error must light the sidebar dot');
    await page.locator('.nav-item[data-page="settings"]').click();
    await settle();
    assert.equal(await page.evaluate(()=>document.querySelector('.settings-panel.active')?.dataset.settingsPanel),'api','red dot click should land on 接口状态');
    assert.equal(await page.locator('[data-api-check="dhl"]').evaluate(el=>el.classList.contains('bad')),true);
    await page.evaluate(()=>{ saveApiStatuses({}); renderApiStatusLights(); });
    assert.equal(await page.locator('#navSettingsAlert').isHidden(),true,'dot disappears once statuses are fine');
    // accent still works from its new home
    await page.locator('[data-settings-tab="appearance"]').click();
    await page.locator('[data-accent-choice="teal"]').click();
    assert.equal(await page.evaluate(()=>document.documentElement.dataset.accent),'teal');
    await page.locator('[data-accent-choice="violet"]').click();
    assert.equal(await page.evaluate(()=>document.documentElement.dataset.accent),undefined);
    // backup info from health
    await page.locator('[data-settings-tab="data"]').click();
    const backupInfo = await page.locator('#macBackupInfo').innerText();
    assert.match(backupInfo,/上次备份 3 小时前/,backupInfo);
    assert.match(backupInfo,/\/Users\/me\/iCloud\/OTS/,backupInfo);
    assert.equal(await page.locator('#macResetBackupDirBtn').isHidden(),false,'non-default dir shows 恢复默认目录');
    assert.match(await page.locator('#savePulse').getAttribute('title'),/上次备份 3 小时前/);

    // 1b. 侧栏分三组、设置单独在左下角：展开哪个二级菜单它都不动；没展开时每组里的行距一样；数字只留任务和物流；左下角先写「已保存」。
    const sidebar = async target => {
      await page.evaluate(id=>setPage(id),target);
      await settle();
      return page.evaluate(()=>{
        const top = el => Math.round(el.getBoundingClientRect().top*10)/10;
        const items = group => [...group.querySelectorAll(':scope > .nav-item')];
        const groups = [...document.querySelectorAll('.sidebar .nav-group')];
        const glide = document.querySelector('.nav-glide'), active = document.querySelector('.sidebar .nav-item.active');
        return {
          pages:groups.map(group=>items(group).map(el=>el.dataset.page)),
          steps:groups.flatMap(group=>items(group).slice(1).map((el,i)=>Math.round((top(el)-top(items(group)[i]))*10)/10)),
          settings:top(document.querySelector('.sidebar .nav-item[data-page="settings"]')),
          glideOff:Math.abs(top(glide)-top(active)),
          open:[...document.querySelectorAll('.nav-sub.open')].map(el=>el.id),
          counts:[...document.querySelectorAll('.sidebar [data-nav-count]')].map(el=>el.dataset.navCount),
          foot:[...document.querySelector('.sidebar .team').children].sort((a,b)=>a.getBoundingClientRect().left-b.getBoundingClientRect().left).map(el=>el.id||el.className)
        };
      });
    };
    const home = await sidebar('dashboard');
    assert.deepEqual(home.pages,[['dashboard','my-tasks','calendar'],['order-list','customers','logistics'],['amount','platform','subscriptions'],['settings']]);
    assert.equal(new Set(home.steps).size,1,`rows keep one distance: ${home.steps}`);
    assert.deepEqual(home.counts,['my-tasks','logistics'],'only the numbers that ask for work');
    assert.deepEqual(home.foot,['savePulse','app-version','appUpdateBtn','appRefreshBtn']);
    for (const [target,menu] of [['amount','navInsights'],['platform','navCosts'],['subscriptions','navSubs'],['settings',null]]) {
      const now = await sidebar(target);
      assert.deepEqual(now.open,menu?[menu]:[],`only its own sub-menu is open on ${target}`);
      assert.equal(now.settings,home.settings,`设置 stays put on ${target}`);
      assert.ok(now.glideOff<=1,`the highlight sits on the active row on ${target} (off by ${now.glideOff})`);
    }
    // 窄窗口左下角那块不显示，设置还要在底部那排里。
    await page.setViewportSize({width:700,height:900});
    await settle();
    assert.equal(await page.locator('.sidebar-foot').isVisible(),false);
    assert.equal(await page.locator('.sidebar .nav-item[data-page="settings"]').isVisible(),true,'设置 stays in the bottom bar of a narrow window');
    await page.setViewportSize({width:1440,height:920});
    await settle();

    // 顶栏的页名：有二级菜单的每一页写自己的名字，不写上一级的（以前三页都叫「数据与目标」，两页都叫「费用」）。
    const names={amount:'金额统计',analysis:'经营分析',targets:'业绩目标',profit:'利润',platform:'平台费用',company:'公司成本',subscriptions:'续费列表','subs-calendar':'续费日历','subs-analysis':'续费分析','subs-history':'续费历史',settings:'设置',dashboard:'工作台'};
    for (const [target,name] of Object.entries(names)) {
      await page.evaluate(target=>setPage(target),target);
      assert.equal(await page.locator('.page-title').innerText(),name,'page name of '+target);
    }

    // 2. 数据与目标的二级菜单：金额统计 / 经营分析 / 业绩目标 / 利润，互相能切，侧栏「数据与目标」一直亮着（宽窗口页顶不放页签）。
    await page.evaluate(()=>setPage('amount'));
    await settle();
    for (const target of ['analysis','targets','profit','amount']) {
      await page.locator('#navInsights [data-page="'+target+'"]').click();
      await settle();
      assert.equal(await page.evaluate(()=>document.querySelector('.page.active')?.id),'page-'+target,'insight tab '+target);
      assert.equal(await page.locator('#navInsights [data-page="'+target+'"]').evaluate(el=>el.classList.contains('active')),true,'the sub-menu item of the page shown is active');
      assert.equal(await page.locator('.nav-item[data-nav-group="insights"]').evaluate(el=>el.classList.contains('active')),true,'sidebar 数据与目标 stays highlighted on '+target);
    }
    assert.equal(await page.locator('#page-analysis #analysisSection').count(),1,'analysis lives on its own page');
    assert.equal(await page.locator('#amountMonth').count(),0,'金额统计 keeps only the chart range');
    // Empty current month → chart range falls back to 上月 and the analysis month to the last month with data.
    // 下拉框仍是「本月」，只是数字临时按上月算，并写明原因（以前直接把下拉框改成「上月」）。
    assert.equal(await page.locator('#chartRange').inputValue(),'this','the select keeps 本月');
    assert.equal(await page.evaluate(()=>effectiveChartRange()),'last','本月 empty → numbers use 上月');
    assert.match(await page.locator('#amountRangeNote').innerText(),/本月还没有正式订单/);
    await page.locator('#navInsights [data-page="analysis"]').click();
    await settle();
    assert.equal(await page.evaluate(()=>activeBusinessMonth),last,'analysis month falls back to the latest month with orders');
    assert.equal(await page.locator('#analysisFallbackNote').isHidden(),false);
    await page.locator('#navInsights [data-page="amount"]').click();
    await settle();
    assert.equal(await page.locator('#reportUsd').innerText(),'$1,800','numbers follow the fallback month');
    // 重画（保存、汇率到达）后说明还在，数字也还按上月（以前重画一次说明就没了）。
    await page.evaluate(()=>render());
    await settle();
    assert.match(await page.locator('#amountRangeNote').innerText(),/本月还没有正式订单/,'fallback note survives a re-render');
    assert.equal(await page.locator('#reportUsd').innerText(),'$1,800');
    // Touching the month stops the fallback.
    await page.locator('#navInsights [data-page="analysis"]').click();
    await settle();
    await page.locator('#businessNextBtn').click();
    await settle();
    assert.equal(await page.evaluate(()=>activeBusinessMonth),ym(0));
    assert.equal(await page.locator('#analysisFallbackNote').isHidden(),true,'manual month choice is respected');
    await page.locator('#navInsights [data-page="amount"]').click();
    await settle();
    await page.locator('#chartRange').selectOption('last');
    await page.locator('#chartRange').selectOption('this');
    await page.evaluate(()=>render());
    assert.equal(await page.evaluate(()=>effectiveChartRange()),'this','after a manual choice the fallback stops');
    assert.equal(await page.locator('#amountRangeNote').isVisible(),false,'no fallback note after a manual choice');
    await settle();
    assert.equal(await page.locator('#chartRange').inputValue(),'this','manual range choice is respected');

    // 3. Board column subtitles (order unchanged).
    await page.evaluate(()=>setPage('dashboard'));
    await settle();
    const heads = await page.evaluate(()=>[...document.querySelectorAll('#pipeline .board-column')].map(col=>({stage:col.dataset.stage,sub:col.querySelector('.board-column-sub')?.textContent||''})));
    assert.deepEqual(heads.map(h=>h.stage),['quote','production','balance','shipment']);
    assert.match(heads.find(h=>h.stage==='production').sub,/已收定金/);
    assert.match(heads.find(h=>h.stage==='balance').sub,/等尾款/);
    assert.ok(heads.every(h=>h.sub),'every column has a subtitle so the four heads share one structure');
    const geo = await page.evaluate(()=>[...document.querySelectorAll('#pipeline .board-column')].map(col=>{
      const head=col.querySelector('.board-column-head').getBoundingClientRect();
      const title=col.querySelector('.board-column-title').getBoundingClientRect();
      const meta=col.querySelector('.board-column-meta').getBoundingClientRect();
      return {h:Math.round(head.height),sameLine:Math.abs((title.top+title.height/2)-(meta.top+meta.height/2))<4,cards:[...col.querySelectorAll('.board-card')].map(c=>Math.round(c.getBoundingClientRect().height)),subs:col.querySelectorAll('.oc-sub').length};
    }));
    assert.ok(geo.every(g=>g.h===geo[0].h),`column heads share one height: ${geo.map(g=>g.h)}`);
    assert.ok(geo.every(g=>g.sameLine),'count · amount stays on the title line');
    const cardHeights=geo.flatMap(g=>g.cards);
    assert.ok(cardHeights.every(h=>Math.abs(h-cardHeights[0])<=1),`board cards share one height: ${cardHeights}`);
    assert.ok(geo.every(g=>g.subs===0),'no extra 待收 row on cards');

    // 4. Feishu checkbox remembers the last choice.
    await page.evaluate(()=>openOrder(''));
    const box = page.locator('#orderModal [name="sendFeishuNotification"]');
    assert.equal(await box.isChecked(),true,'first run defaults to checked');
    await box.uncheck();
    await page.locator('#orderForm [name="client"]').fill('Carl');
    await page.locator('#orderForm [name="client"]').press('Escape');
    await page.locator('#orderForm [name="amount"]').fill('500');
    // 只触发保存，不把 upsertOrder 的 promise 交回 Playwright（macOS 上偶发 "Resulting promise was garbage collected"）；下一行等订单真的进了 state。
    await page.evaluate(()=>{ upsertOrder(document.getElementById('orderForm')); });
    await page.waitForFunction(()=>state.orders.some(o=>o.client==='Carl'));
    await page.evaluate(()=>closeOrder());
    await page.evaluate(()=>openOrder(''));
    assert.equal(await box.isChecked(),false,'unchecked choice is remembered for the next new order');
    assert.equal(await page.evaluate(()=>localStorage.getItem('ots-feishu-send-v1')),'0');
    await page.evaluate(()=>closeOrder());
    await page.evaluate(()=>openOrder('o1'));
    assert.equal(await page.evaluate(()=>document.getElementById('orderFeishuNotificationField').style.display),'none','editing an existing order never shows the checkbox');
    await page.evaluate(()=>closeOrder());

    assert.equal(errors.length,0,errors.join('\n'));
    console.log('Settings / sidebar UI passed: 配色+弹窗+API moved to settings with red-dot alert, 数据与目标 three tabs with empty-month fallback, column subtitles, Feishu choice memory, backup info.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
