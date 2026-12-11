// 省步骤三处（用词统一第二批）：
// 1. 粘贴识别只有一个「识别」：AI 识别开着走 AI，关着走本机规则；本机结果卡上的「AI 识别」只在 AI 关着时出现。
// 2. 报错是白话：软件后台回了错误又没说原因时，正文写「发生了什么 + 现在做什么」，HTTP 状态码只在悬停提示里。
// 3. 提示里写「设置 › 某一栏」的带「打开设置」按钮，点了到那一栏；订单弹窗开着时先按它的规矩关。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, h } = require('./helpers/board-page');

(async () => {
  const browser = await launchBrowser();
  try {
    const { page, errors, dialogs } = await openBoard(browser, { orders:[] }, { port:47971 });
    const setAi = enabled => page.evaluate(enabled => safeStorage.setItem(aiSettingsKey, JSON.stringify({
      ...getAiSettings(), enabled, baseUrl:'https://fixture.example/v1', model:'fixture', apiKeySaved:true
    })), enabled);

    // ---- 1. 一个「识别」 ----
    await page.evaluate(() => openOrder(''));
    await page.waitForFunction(() => document.getElementById('orderModal').classList.contains('open'));
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#orderModal .paste-assist-actions button')].map(b => b.textContent.trim())), ['清空', '识别']);
    assert.equal(await page.locator('#pasteAssistAiBtn').count(), 0);
    let aiRequests = 0;
    await page.route('**/api/ai-chat', route => { aiRequests += 1; return route.fulfill({ json:{ choices:[{ message:{ content:'{}' } }] } }); });
    await setAi('否');
    assert.equal(await page.evaluate(() => aiRecognitionOn()), false);
    await page.locator('#pasteAssistInput').fill('ok');
    await page.locator('#pasteAssistAnalyzeBtn').click();
    await page.locator('#pasteAssistResults [data-paste-run-ai]').waitFor();
    assert.equal(aiRequests, 0, 'AI off: recognition stays on this Mac');
    await setAi('是');
    assert.equal(await page.evaluate(() => aiRecognitionOn()), true);
    await page.locator('#pasteAssistAnalyzeBtn').click();
    await page.waitForFunction(() => !document.getElementById('pasteAssistAnalyzeBtn').disabled && document.getElementById('pasteAssistResults').textContent.trim());
    assert.equal(aiRequests, 1, 'AI on: the one button asks AI');
    assert.equal(await page.locator('#pasteAssistResults [data-paste-run-ai]').count(), 0, 'AI already ran: no second AI button');
    assert.equal(await page.locator('#pasteAssistAnalyzeBtn').innerText(), '识别');

    // ---- 2. 白话报错 ----
    const failure = await page.evaluate(() => {
      const plain = backendError({ ok:false, status:500 }, {});
      const said = backendError({ ok:false, status:422 }, { message:'订单号重复' });
      const save = backendError({ ok:false, status:503 }, null, `没有保存：${backendFailureText(503)}`);
      return { plain:[plain.message, plain.detail, plain.status], said:[said.message, said.detail], save:save.message };
    });
    assert.deepEqual(failure.plain, ['软件后台出错了，请稍后再试；一直这样就重启 OTS', 'HTTP 500', 500]);
    assert.deepEqual(failure.said, ['订单号重复', 'HTTP 422'], 'the server\'s own reason is kept');
    assert.doesNotMatch(failure.save, /HTTP|\d{3}/);
    await page.evaluate(() => toast('备份列表没读出来', { tone:'error', detail:'HTTP 500' }));
    const errorToast = page.locator('.toast-item', { hasText:'备份列表没读出来' });
    assert.equal(await errorToast.getAttribute('title'), 'HTTP 500');
    assert.doesNotMatch(await errorToast.innerText(), /HTTP/);

    // ---- 3. 「设置 › …」能点过去 ----
    await page.evaluate(() => document.querySelector('#orderForm [name="note"]').value = '');
    await page.evaluate(() => toast('当月汇率已经 9 天没更新', { tone:'error', desc:'「设置 › 汇率设置」里能看到详情', ...settingsAction('exchange') }));
    const rateToast = page.locator('.toast-item', { hasText:'当月汇率已经 9 天没更新' });
    const open = rateToast.locator('button', { hasText:'打开设置' });
    assert.equal(await open.count(), 1);
    await open.click();
    // 订单弹窗开着、表单没改过：直接关掉，到设置的汇率那一栏。
    await page.waitForFunction(() => !document.getElementById('orderModal').classList.contains('open'));
    await page.waitForFunction(() => document.querySelector('.settings-menu [data-settings-tab="exchange"]')?.classList.contains('active')
      && document.querySelector('[data-settings-panel="exchange"]')?.classList.contains('active'));
    await h.quiet(page);

    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
    console.log('Fewer steps passed: one recognize button follows the AI switch, backend errors are plain with the code in the tooltip, 设置 › … toasts open that tab.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
