#!/usr/bin/env node
// 通知面板的「今天 / 昨天 / 更早」按当地日历的天算，夏令时换季前后一天是 23 或 25 小时也不会分错组。
// 单独一个文件：它自己定页面时间（Playwright 的 clock），换日期跑全套时（OTS_TEST_NOW）同一个文件里的其它页面就不能跟着换。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard } = require('./helpers/board-page');

(async () => {
  const browser = await launchBrowser();
  try {
    const inNewYork = { newContext:options => browser.newContext({ ...options, timezoneId:'America/New_York' }) };
    const { page, errors, dialogs } = await openBoard(inNewYork, { orders:[] });
    for (const [today, event, expected] of [
      ['2026-03-09T12:00:00-04:00', '2026-03-07 23:30', '更早'],
      ['2026-11-02T12:00:00-05:00', '2026-11-01 00:30', '昨天']
    ]) {
      await page.clock.setFixedTime(new Date(today));
      const group = await page.evaluate(([today, event]) => {
        safeStorage.setItem('ots-notif-events-v1', JSON.stringify([
          { id:'dst-now', kind:'info', title:'now', time:today },
          { id:'dst-edge', kind:'info', title:'edge', time:event }
        ]));
        uiToggleNotifs(true);
        uiRenderNotifs();
        const card = document.querySelector('[data-notif-id="dst-edge"]');
        let header = card?.previousElementSibling;
        while (header && !header.matches('.notif-group')) header = header.previousElementSibling;
        return header?.textContent;
      }, [today, event]);
      assert.equal(group, expected, 'notification headings use local calendar days across daylight-saving transitions');
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
    console.log('Notification day groups UI passed: local calendar days across both daylight-saving changes.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
