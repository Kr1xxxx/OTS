#!/usr/bin/env node
// 客户来源：档案里的「来源」（新建、编辑、客户和订单一起建）、客户页的筛选和「补来源」（先猜、一起保存、撤销）、
// 设置里增减选项、经营分析的「客户从哪来」和「每花 1 元带来」、导出和合并。费用接口用真的存储模块（内存里的 SQLite）接住。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createCostStore } = require('../mac-app/cost-store');
const { html } = require('./helpers/page-source');

const now = new Date('2026-11-20T10:00:00+08:00');
const squash = text => text.replace(/\s+/g, ' ').trim();
const base = { currency:'USD', orderType:'定金订单', productType:'睫毛', logisticsStatus:'未发货', logs:[], shipments:[], attachments:[], country:'🇺🇸 美国 United States' };
const order = (id, client, month, amount, extra = {}) => ({ ...base, id, num:`K-${id}`, client, stage:'production', amount, paidAmount:0, paymentChannel:'PayPal', createdAt:`${month}-05`, orderMonth:month, updated:`${month}-05 09:00`, ...extra });
const data = {
  demoCleared:true, demoCustomersCleared:true, trashOrders:[], deletedOrders:[],
  exchangeSettings:{ monthlyRates:{ '2026-05':7, '2026-10':7.1, '2026-11':7.2 }, manualMonths:['2026-05', '2026-10', '2026-11'] },
  orders:[
    order('a1', 'Alpha Lash', '2026-10', 1000), order('a2', 'Alpha Lash', '2026-11', 500),
    order('a3', 'Alpha Lash', '2026-11', 900, { stage:'quote' }), order('a4', 'Alpha Lash', '2025-12', 5000, { stage:'done', paidAmount:5000 }),
    order('b1', 'Bravo Hair', '2026-11', 800),
    order('c1', 'Charlie Beauty', '2026-10', 300, { paymentChannel:'阿里巴巴' }), order('c2', 'Charlie Beauty', '2026-11', 200, { paymentChannel:'阿里巴巴' }),
    order('d1', 'Delta Studio', '2026-11', 400, { paymentChannel:'Stripe', country:'🇬🇧 英国 United Kingdom' }),
    order('f1', 'Foxtrot Supply', '2026-11', 100)
  ],
  customers:{
    'Alpha Lash':{ client:'Alpha Lash', source:'阿里国际站', paymentMethod:'PayPal' },
    'Bravo Hair':{ client:'Bravo Hair', source:'独立站', paymentMethod:'PayPal' },
    'Echo Wigs':{ client:'Echo Wigs', alibabaId:'echo-made-up', updated:'2026-09-01 09:00' },
    'Foxtrot Supply':{ client:'Foxtrot Supply', source:'TikTok', paymentMethod:'PayPal' },
    'Golf Trading':{ client:'Golf Trading', updated:'2026-08-01 09:00' }
  }
};

(async () => {
  const browser = await chromium.launch({ headless:true });
  const errors = [];
  try {
    const costs = createCostStore(new DatabaseSync(':memory:'));
    costs.save({ book:'platform', item:{ kind:'base', name:'出口通', amount:1200, startsOn:'2026-01-01', endsOn:'2026-12-31' } });
    costs.setMonth({ book:'platform', kind:'ad', month:'2026-10', amount:500 });
    const db = { data:JSON.parse(JSON.stringify(data)), revision:1 };
    const context = await browser.newContext({ viewport:{ width:1440, height:1000 }, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
    await context.addInitScript(dark => { if (dark) localStorage.setItem('trade-order-system-theme', 'dark'); }, Boolean(process.env.UI_DARK));
    const page = await context.newPage();
    await page.clock.setFixedTime(now);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const request = route.request();
      if (!/^https?:/.test(request.url())) return route.continue();
      const pathname = new URL(request.url()).pathname;
      if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
      if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', ...db } });
      if (pathname === '/api/save') {
        db.data = request.postDataJSON().state.data;
        db.revision += 1;
        return route.fulfill({ json:{ ok:true, revision:db.revision, backup:{ ok:true, skipped:true } } });
      }
      if (pathname === '/api/costs') return route.fulfill({ json:{ ok:true, ...costs.list() } });
      if (pathname === '/api/subscriptions') return route.fulfill({ json:{ ok:true, items:[], usdCnyRate:7.1, customCategories:[], customCycles:[], customPaymentMethods:[] } });
      return route.fulfill({ json:{ ok:true } });
    });
    const shot = async name => {
      if (!process.env.UI_SCREENSHOT) return;
      await page.waitForTimeout(700);
      await page.screenshot({ path:`${process.env.UI_SCREENSHOT}.${name}.png` });
    };
    const saved = async () => { await page.evaluate(() => window.flushPendingSave()); return db.data; };
    const pick = (selector, value) => page.evaluate(([selector, value]) => commitAppSelectValue(document.querySelector(selector), value), [selector, value]);
    const listed = () => page.$$eval('#customerList [data-view-customer]', rows => rows.map(row => row.dataset.viewCustomer).sort());
    const sourceRows = () => page.$$eval('#analysisSources .business-product-row', rows => rows.map(row => `${row.querySelector('.business-product-name').textContent} | ${row.querySelector('.business-product-value').textContent}`));
    const reload = async () => {
      await page.goto('http://127.0.0.1:47561/trade-order-system.html');
      await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    };
    await reload();

    // 经营分析：今年的成交，报价单和去年的不算；还没填来源的放最后。
    await page.evaluate(() => setPage('analysis'));
    await page.waitForSelector('#analysisSourceReturn .analysis-rank');
    assert.equal(await page.textContent('#analysisSourcesMeta'), '2026年 · 全部产品 · 按成交额');
    assert.deepEqual(await sourceRows(), ['阿里国际站 | 1 位 · 2 单 · $1,500', '独立站 | 1 位 · 1 单 · $800', 'TikTok | 1 位 · 1 单 · $100', '还没填来源去补 → | 2 位 · 3 单 · $900']);
    // 会员 1200 ÷ 12 × 11 个月 + 广告 500 = 1600；1000 × 7.1 + 500 × 7.2 = 10700；10700 ÷ 1600 = 6.7。
    const cells = async () => (await page.$$eval('#analysisSourceReturn .analysis-rank', items => items.map(item => item.textContent))).map(squash);
    assert.deepEqual(await cells(), ['阿里今年花了¥1,600平台费用 1–11 月', '每花 1 元带来¥6.7成交 ¥10,700']);
    assert.match(await page.textContent('#analysisSourceReturn .section-meta'), /还没填来源的客户没算进去/);
    // 产品筛选不影响这一块；翻到去年按去年的算，那年没有平台费用就不出下面两格。
    await page.evaluate(() => { document.getElementById('analysisProduct').value = '假发'; renderAnalysisPage(); });
    assert.equal((await sourceRows()).length, 4);
    await page.evaluate(() => { document.getElementById('analysisProduct').value = 'all'; analysisMonthTouched = true; activeBusinessMonth = '2025-12'; renderAnalysisPage(); });
    assert.deepEqual(await sourceRows(), ['阿里国际站 | 1 位 · 1 单 · $5,000']);
    assert.deepEqual(await cells(), []);
    await page.evaluate(() => { activeBusinessMonth = '2026-11'; renderAnalysisPage(); });
    await page.locator('#analysisSources').scrollIntoViewIfNeeded();
    await shot('analysis');

    // 藏起金额时，这一块的成交、花费、每花 1 元带来也都盖住。
    await page.click('#amountsBtn');
    assert.deepEqual((await sourceRows()).slice(0, 2), ['阿里国际站 | 1 位 · 2 单 · ••••', '独立站 | 1 位 · 1 单 · ••••']);
    assert.deepEqual(await cells(), ['阿里今年花了••••平台费用 1–11 月', '每花 1 元带来••••成交 ••••']);
    await page.click('#amountsBtn');

    // 点一个来源：客户页只看它。
    await page.click('[data-analysis-source="独立站"]');
    await page.waitForSelector('#page-customers.active');
    assert.deepEqual(await listed(), ['Bravo Hair']);
    await pick('#customerSourceFilter', 'missing');
    assert.deepEqual(await listed(), ['Charlie Beauty', 'Delta Studio', 'Echo Wigs', 'Golf Trading']);
    // 设置里没有、但还有客户在用的来源也能筛。
    await pick('#customerSourceFilter', 'source:TikTok');
    assert.deepEqual(await listed(), ['Foxtrot Supply']);
    await pick('#customerSourceFilter', '');
    assert.equal(await page.textContent('#customerSourceFillBtn'), '补来源 · 4 位');
    await shot('customers');

    // 补来源：阿里的两位先选好，另外两位空着；一位一位选，或者空着的一起选。
    await page.click('#customerSourceFillBtn');
    await page.waitForSelector('#customerSourceModal.open');
    const picks = () => page.$$eval('#customerSourceForm [data-source-client]', items => items.map(item => [item.dataset.sourceClient, item.value]));
    assert.deepEqual(await picks(), [['Charlie Beauty', '阿里国际站'], ['Echo Wigs', '阿里国际站'], ['Delta Studio', ''], ['Golf Trading', '']]);
    assert.deepEqual((await page.$$eval('.source-row small', items => items.map(item => item.textContent))), ['2 单都是阿里巴巴收款', '档案里有阿里 ID', '1 单 · Stripe · 🇬🇧 英国', '还没有订单']);
    assert.equal(await page.textContent('#customerSourceSaveBtn'), '保存 2 位');
    assert.equal(await page.textContent('#customerSourceFootInfo'), '2 位先空着，以后还能补');
    await shot('fill');
    // 没改过直接关；改过先问。
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#customerSourceModal.open'));
    await page.click('#customerSourceFillBtn');
    await pick('[data-source-client="Delta Studio"]', 'Instagram');
    await pick('[data-source-rest]', '展会');
    assert.deepEqual((await picks()).slice(2), [['Delta Studio', 'Instagram'], ['Golf Trading', '展会']], '「空着的都选」不动已经选好的');
    assert.equal(await page.$eval('[data-source-rest]', select => select.value), '');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#confirmModal.open');
    await page.click('#confirmCancelBtn');
    await pick('[data-source-client="Golf Trading"]', '');
    await page.click('#customerSourceSaveBtn');
    await page.waitForFunction(() => !document.querySelector('#customerSourceModal.open'));
    let stored = (await saved()).customers;
    assert.deepEqual(['Charlie Beauty', 'Delta Studio', 'Echo Wigs', 'Golf Trading'].map(name => stored[name]?.source || ''), ['阿里国际站', 'Instagram', '阿里国际站', '']);
    // 没建过档的客户：收款方式、国家按订单里的，不变成默认的阿里巴巴；更新时间不动，变更记录写一条。
    assert.equal(stored['Delta Studio'].paymentMethod, 'Stripe');
    assert.match(stored['Delta Studio'].country, /英国/);
    assert.equal(stored['Echo Wigs'].updated, '2026-09-01 09:00');
    assert.equal(stored['Echo Wigs'].history[0].text, '更新：来源：空 → 阿里国际站');
    assert.equal(await page.textContent('#customerSourceFillBtn'), '补来源 · 1 位');
    // 撤销：之后又改过的那位不动。
    await page.evaluate(() => { state.customers['Echo Wigs'].note = '后来又改过'; });
    await page.locator('#toast .toast-undo').last().click();
    stored = (await saved()).customers;
    assert.equal(Object.hasOwn(stored, 'Delta Studio'), false, '补来源时才建的档案一起撤掉');
    assert.equal(stored['Echo Wigs'].source, '阿里国际站');

    // 编辑档案：设置里已经没有的来源还选得中，保存不丢；改掉来源记进变更记录。
    await page.evaluate(() => openCustomerModal('Foxtrot Supply', { viewOnly:true }));
    assert.match(squash(await page.textContent('#customerDetailInfoGrid')), /来源TikTok/);
    await page.click('#customerDetailEditBtn');
    assert.equal(await page.$eval('#customerForm [name="source"]', select => select.value), 'TikTok');
    await shot('edit');
    await page.fill('#customerForm [name="note"]', '改备注');
    await page.click('#customerFooterSaveBtn');
    await page.waitForFunction(() => !document.querySelector('#customerModal.open'));
    assert.equal((await saved()).customers['Foxtrot Supply'].source, 'TikTok');
    await page.evaluate(() => openCustomerModal('Foxtrot Supply', { viewOnly:false }));
    await pick('#customerForm [name="source"]', 'WhatsApp');
    await page.click('#customerFooterSaveBtn');
    await page.waitForFunction(() => !document.querySelector('#customerModal.open'));
    stored = (await saved()).customers['Foxtrot Supply'];
    assert.deepEqual([stored.source, stored.history[0].text], ['WhatsApp', '更新：来源：TikTok → WhatsApp']);

    // 新建客户：上一位的来源不带过来，没选就空着，算「还没填」，不替他填。
    await page.evaluate(() => openCustomerModal(''));
    assert.equal(await page.$eval('#customerForm [name="source"]', select => select.value), '');
    await page.fill('#customerForm [name="name"]', 'Hotel Hair');
    await pick('#customerForm [name="source"]', '老客户介绍');
    await page.click('#customerFooterSaveBtn');
    await page.waitForFunction(() => !document.querySelector('#customerModal.open'));
    assert.equal((await saved()).customers['Hotel Hair'].source, '老客户介绍');

    // 客户和订单一起建：来源在第一屏，跟着档案一起存。
    await page.evaluate(() => openCombinedCustomerOrderModal({ customerFields:{ name:'India Lash' }, orderFields:{ amount:120 } }));
    assert.ok(await page.locator('#combinedCustomerForm .field:has([name="source"])').isVisible());
    await pick('#combinedCustomerForm [name="source"]', 'Instagram');
    await shot('combined');
    await page.click('#combinedSaveBtn');
    await page.waitForFunction(() => !document.querySelector('#combinedCustomerOrderModal.open'));
    assert.equal((await saved()).customers['India Lash'].source, 'Instagram');

    // 设置里加一个、删一个；删掉的来源，已经这样填的客户不变。
    await page.evaluate(() => { setPage('settings'); document.querySelector('[data-settings-tab="customer"]').click(); });
    await page.fill('#settingsSourceInput', 'Facebook');
    await page.press('#settingsSourceInput', 'Enter');
    await page.click('[data-settings-remove="customerSources"][data-value="独立站"]');
    await page.locator('#settingsSourceList').scrollIntoViewIfNeeded();
    await shot('settings');
    let after = await saved();
    assert.deepEqual(after.customerSources, ['Facebook', '阿里国际站', 'Instagram', 'WhatsApp', '老客户介绍', '展会', '其他']);
    assert.equal(after.customers['Bravo Hair'].source, '独立站');
    await reload();
    assert.deepEqual(await page.evaluate(() => state.customerSources), after.customerSources, '重开软件还是这几个');
    assert.equal(await page.evaluate(() => state.customers['Bravo Hair'].source), '独立站');

    // 导出的客户表有「来源」；合并时保留的那位没填就用另一位的，两边不一样记进备注。
    const [head, ...rows] = await page.evaluate(() => exportSheetTable('customers').rows);
    assert.equal(rows.find(row => row[0] === 'Bravo Hair')[head.indexOf('来源')], '独立站');
    assert.match(await page.evaluate(() => mergedCustomerNote(state.customers['Bravo Hair'], state.customers['Alpha Lash'], 'Alpha Lash')), /原来源：阿里国际站/);
    await page.evaluate(() => { runCustomerMerge('Golf Trading', 'Hotel Hair'); });
    await page.waitForFunction(() => !state.customers['Hotel Hair']);
    assert.equal((await saved()).customers['Golf Trading'].source, '老客户介绍');

    // 来源都填好了：按钮和「还没填来源」都不出现。
    await page.evaluate(() => { clientHistory().forEach(({ client }) => { state.customers[client] = { client, ...state.customers[client], source:state.customers[client]?.source || '其他' }; }); setPage('customers'); });
    assert.equal(await page.isVisible('#customerSourceFillBtn'), false);
    assert.equal(await page.locator('#customerSourceFilter option[value="missing"]').count(), 0);

    assert.deepEqual(errors, []);
    console.log('Customer source passed: the field survives every way a profile is saved, missing ones are guessed and filled in one go with undo, the analysis adds up deals per source and what 1 yuan of Alibaba fees brings in.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
