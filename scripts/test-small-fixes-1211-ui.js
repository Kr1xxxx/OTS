#!/usr/bin/env node
// 2026-12-11 几处小毛病：
// 1. 「新客户和订单」一起建的弹窗开着时点提示上的「打开设置」：以前设置页开在弹窗下面，像没反应。现在先关弹窗（改过的先问），再到设置那一栏。
// 2. 开了 AI 识别但还没存 API Key：点「识别」不再发请求、报「密钥不对或没保存」，直接用本地识别，
//    上面一句「还没填 API Key」，带「去填 API Key」，点了到「设置 › AI 识别」。订单弹窗和客户弹窗都是。
// 3. 续费日历右边六个月的小柱：悬停出软件自己的提示条（data-chart-tip），不再用系统的 title。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard } = require('./helpers/board-page');

(async () => {
  const browser = await launchBrowser();
  try {
    const { page, context, errors, dialogs } = await openBoard(browser, { orders:[] }, { port:47975 });
    const settingsShown = () => page.evaluate(() => [document.querySelector('.page.active')?.id, document.querySelector('[data-settings-panel].active')?.dataset.settingsPanel].join());
    const combinedOpen = () => page.evaluate(() => document.getElementById('combinedCustomerOrderModal').classList.contains('open'));
    const toastSettings = () => page.evaluate(() => toast('测试提示', { tone:'error', ...settingsAction('data') }));
    const settingsButton = () => page.locator('#toast button', { hasText:'打开设置' }).last();

    // ---- 1. 新客户和订单的弹窗 ----
    await page.evaluate(() => openCombinedCustomerOrderModal({ customerFields:{ name:'Sample Buyer' } }));
    assert.equal(await combinedOpen(), true);
    await toastSettings();
    await settingsButton().click();
    await page.waitForFunction(() => !document.getElementById('combinedCustomerOrderModal').classList.contains('open'));
    assert.equal(await settingsShown(), 'page-settings,data', 'untouched dialog: closed, settings at 数据管理');

    // 改过的：先问；选「继续编辑」就留在弹窗里，选「放弃修改」再去设置。
    await page.evaluate(() => { setPage('dashboard'); openCombinedCustomerOrderModal({ customerFields:{ name:'Sample Buyer' } }); });
    await page.locator('#combinedCustomerForm [name="phone"]').fill('+1 555 0100');
    await toastSettings();
    await settingsButton().click();
    await page.locator('#confirmModal.open').waitFor();
    await page.locator('#confirmCancelBtn').click();
    await page.waitForFunction(() => !document.getElementById('confirmModal').classList.contains('open'));
    assert.equal(await combinedOpen(), true, '继续编辑: the dialog stays');
    assert.notEqual((await settingsShown()).split(',')[0], 'page-settings');
    await toastSettings();
    await settingsButton().click();
    await page.locator('#confirmModal.open #confirmOkBtn').click();
    await page.waitForFunction(() => !document.getElementById('combinedCustomerOrderModal').classList.contains('open'));
    assert.equal(await settingsShown(), 'page-settings,data');

    // ---- 2. 开了 AI、没存 Key ----
    let aiRequests = 0;
    await page.route('**/api/ai-chat', route => { aiRequests += 1; return route.fulfill({ status:400, json:{ ok:false, message:'API Key 未保存' } }); });
    await page.evaluate(() => safeStorage.setItem(aiSettingsKey, JSON.stringify({ ...getAiSettings(), enabled:'是', baseUrl:'https://fixture.example/v1', model:'fixture', apiKeySaved:false })));
    assert.equal(await page.evaluate(() => [aiRecognitionOn(), aiRecognitionNeedsKey()].join()), 'false,true');
    const text = 'Sample Buyer +44 7700 900123, 12 Example Road, Preston, PR2 2LE, United Kingdom';

    await page.evaluate(() => { setPage('dashboard'); openOrder(''); });
    await page.locator('#pasteAssistInput').fill(text);
    await page.locator('#pasteAssistAnalyzeBtn').click();
    const orderNotice = page.locator('#pasteAssistResults [data-paste-source="local"]');
    await orderNotice.waitFor();
    assert.match(await orderNotice.innerText(), /还没填 API Key/);
    assert.equal(await page.locator('#pasteAssistResults .paste-error-card').count(), 0, 'no error card');
    assert.equal(await page.locator('#pasteAssistResults [data-paste-run-ai]').count(), 0, 'no 「AI 识别」 button that would fail the same way');
    assert.match(await page.locator('#pasteAssistResults').innerText(), /识别到可填字段/, 'the local result is shown');
    if (process.env.UI_SCREENSHOT) await page.locator('#pasteAssistResults').screenshot({ path:`${process.env.UI_SCREENSHOT}.order.png` });
    await orderNotice.locator('[data-ai-open-settings]').click();
    await page.waitForFunction(() => !document.getElementById('orderModal').classList.contains('open'));
    assert.equal(await settingsShown(), 'page-settings,ai');

    await page.evaluate(() => { setPage('customers'); openCustomerModal(''); });
    await page.locator('#customerPasteInput').fill(text);
    await page.locator('#customerPasteAnalyzeBtn').click();
    const customerNotice = page.locator('#customerPasteResults [data-paste-source="local"]');
    await customerNotice.waitFor();
    assert.match(await customerNotice.innerText(), /还没填 API Key/);
    assert.equal(await page.locator('#customerPasteResults .customer-paste-failure').count(), 0, 'no failure notice');
    if (process.env.UI_SCREENSHOT) await page.locator('#customerPasteResults').screenshot({ path:`${process.env.UI_SCREENSHOT}.customer.png` });
    await customerNotice.locator('[data-ai-open-settings]').click();
    await page.waitForFunction(() => !document.getElementById('customerModal').classList.contains('open'));
    assert.equal(await settingsShown(), 'page-settings,ai');
    assert.equal(aiRequests, 0, 'nothing sent without a key');

    // 存了 Key 之后照旧走 AI。
    await page.evaluate(() => safeStorage.setItem(aiSettingsKey, JSON.stringify({ ...getAiSettings(), apiKeySaved:true })));
    assert.equal(await page.evaluate(() => [aiRecognitionOn(), aiRecognitionNeedsKey()].join()), 'true,false');

    // ---- 3. 续费日历的小柱 ----
    const bars = await page.evaluate(() => {
      const box = document.createElement('div');
      box.innerHTML = subscriptionCalMonthHtml([], '2026-11', '2026-11-16', 7.1);
      return [...box.querySelectorAll('.subs-cal-bar')].map(bar => [bar.hasAttribute('title'), Boolean(bar.dataset.chartTip), bar.getAttribute('aria-label') === bar.dataset.chartTip].join());
    });
    assert.equal(bars.length, 6);
    assert.ok(bars.every(bar => bar === 'false,true,true'), 'month bars: app tooltip, same words for screen readers, no system title');

    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
    await context.close();
    console.log('Small fixes 12-11 test passed.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
