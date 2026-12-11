#!/usr/bin/env node
// 样式「Day to Day」（用户 2026-12-09 选定）：默认就是它，设置 › 外观 › 样式 能换回「原来的样子」。
// 1. <html> 静态写着 data-skin="day"，脚本没跑时第一帧已经是新样子。
// 2. 打开后：第一张数字卡不再是强调色渐变（字是深色），标题前有贴纸，待办行显示贴纸 emoji、不显示线条图标。
// 3. 选「原来的样子」：data-skin 没了，偏好记进 ots-skin-v1，全部回到原来的样子；刷新后第一帧（主脚本之前）就是原来的样子。
// 4. 本机服务写进页面的偏好（ots-prefs meta）比这个端口的本机存储优先，和其他界面偏好一样。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

const pad = n => String(n).padStart(2, '0');
const now = new Date();
const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const month = today.slice(0, 7);
// 一张今天该催款的单：工作台待办里有一条「收款」。
const orders = [{ id:'s1', num:'S-1', client:'Client Skin', amount:1000, paidAmount:300, orderType:'定金订单', depositAmount:300, stage:'balance', currency:'USD', logisticsStatus:'未发货', createdAt:`${month}-01`, orderMonth:month, updated:`${today} 09:00`, logs:[], productType:'假发', paymentChannel:'Paypal', owner:'未分配', country:'🇺🇸 美国 United States', shipments:[], attachments:[], paymentDueDate:today }];

const look = page => page.evaluate(() => {
  const first = document.querySelector('#dashboard > .stat:first-child');
  const task = document.querySelector('#taskList .task');
  return {
    skin:document.documentElement.dataset.skin || '',
    firstBg:getComputedStyle(first).backgroundImage,
    firstValue:getComputedStyle(first.querySelector('.stat-value')).color,
    firstRadius:getComputedStyle(first).borderTopLeftRadius,
    labelSticker:getComputedStyle(first.querySelector('.stat-label'), '::before').content,
    amountSticker:getComputedStyle(document.getElementById('statAmountLabel'), '::before').content,
    taskSticker:task ? getComputedStyle(task.querySelector('.task-sticker')).display : '',
    taskLine:task ? getComputedStyle(task.querySelector('.task-icon .ui-icon')).display : '',
    boardPanelBg:getComputedStyle(document.querySelector('.board-panel')).backgroundColor,
    labelText:first.querySelector('.stat-label').textContent
  };
});
// 把 <head> 末尾记一下这时 <html> 上的 data-skin：earlyLook 之后、主脚本之前，就是第一帧会用的样子。
// 深浅色也一样（以前深色启动先闪一帧浅色）：__firstTheme。
const firstFrameHtml = (meta = '') => html
  .replace('<meta name="ots-prefs" content="">', `<meta name="ots-prefs" content="${meta}">`)
  .replace('</head>', '<script>window.__firstSkin = document.documentElement.getAttribute("data-skin"); window.__firstTheme = document.documentElement.getAttribute("data-theme");</script></head>');

async function firstFrame(browser, { stored = null, theme = null, meta = '', colorScheme = 'light' } = {}) {
  const context = await browser.newContext({ viewport:{ width:1280, height:800 }, colorScheme });
  await context.addInitScript(([skin, theme]) => {
    try {
      if (skin) localStorage.setItem('ots-skin-v1', skin);
      if (theme) localStorage.setItem('trade-order-system-theme', theme);
    } catch (_) {}
  }, [stored, theme]);
  const page = await context.newPage();
  await page.route('**/*', route => route.fulfill({ contentType:'text/html', body:firstFrameHtml(meta) }));
  await page.goto('http://127.0.0.1:47981/trade-order-system.html');
  const first = await page.evaluate(() => ({ skin:window.__firstSkin, theme:window.__firstTheme }));
  await context.close();
  return first;
}
const firstSkin = async (browser, options) => (await firstFrame(browser, options)).skin;
const firstTheme = async (browser, options) => (await firstFrame(browser, options)).theme;

(async () => {
  assert.match(html, /<html lang="zh-CN" data-theme="light" data-skin="day">/, 'the <html> tag carries data-skin="day"');
  const browser = await launchBrowser();
  try {
    // 1. 脚本关掉时就是新样子。
    const still = await browser.newContext({ viewport:{ width:1280, height:800 }, javaScriptEnabled:false });
    const stillPage = await still.newPage();
    await stillPage.route('**/*', route => route.fulfill({ contentType:'text/html', body:html }));
    await stillPage.goto('http://127.0.0.1:47981/trade-order-system.html');
    assert.equal(await stillPage.evaluate(() => document.documentElement.dataset.skin), 'day');
    await still.close();

    // 2. 默认 Day to Day。
    const { page, context, errors, dialogs } = await openBoard(browser, { orders }, { port:47981 });
    await page.waitForSelector('#taskList .task');
    const day = await look(page);
    assert.equal(day.skin, 'day');
    assert.doesNotMatch(day.firstBg, /linear-gradient\(135deg/, 'the first number card is not the accent gradient any more');
    assert.match(day.firstBg, /radial-gradient/, 'the first number card has the widget glow');
    assert.notEqual(day.firstValue, 'rgb(255, 255, 255)', 'the first card has dark numbers like the others');
    assert.equal(day.firstRadius, '30px');
    assert.match(day.labelSticker, /📦/, 'the first card title has its sticker');
    assert.match(day.amountSticker, /💰/);
    assert.equal(day.labelText, '进行中订单', 'the sticker is not part of the title text');
    assert.equal(day.taskSticker, 'block', 'to-do rows show the sticker');
    assert.equal(day.taskLine, 'none', 'and not the line icon');
    assert.equal(day.boardPanelBg, 'rgba(0, 0, 0, 0)', 'no white board behind the four columns');

    // 3. 设置 › 外观 › 样式 → 原来的样子。
    await page.evaluate(() => { setPage('settings'); uiSettingsTab('appearance'); });
    assert.equal(await page.locator('[data-skin-choice="day"]').getAttribute('aria-pressed'), 'true');
    await page.locator('[data-skin-choice="classic"]').click();
    assert.equal(await page.locator('[data-skin-choice="classic"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.evaluate(() => localStorage.getItem('ots-skin-v1')), 'classic');
    await page.evaluate(() => setPage('dashboard'));
    const classic = await look(page);
    assert.equal(classic.skin, '');
    assert.match(classic.firstBg, /linear-gradient\(135deg/, 'the first card is the accent gradient again');
    assert.equal(classic.firstValue, 'rgb(255, 255, 255)');
    assert.equal(classic.labelSticker, 'none');
    assert.equal(classic.taskSticker, 'none');
    assert.notEqual(classic.taskLine, 'none');
    assert.notEqual(classic.boardPanelBg, 'rgba(0, 0, 0, 0)');

    // 刷新：还是原来的样子。
    await page.reload();
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.skin || ''), '');
    // 换回 Day to Day。
    await page.evaluate(() => { setPage('settings'); uiSettingsTab('appearance'); });
    await page.locator('[data-skin-choice="day"]').click();
    assert.equal(await page.evaluate(() => [document.documentElement.dataset.skin, localStorage.getItem('ots-skin-v1')].join()), 'day,day');
    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
    await context.close();

    // 第一帧（主脚本之前）。
    assert.equal(await firstSkin(browser), 'day', 'nothing stored: Day to Day');
    assert.equal(await firstSkin(browser, { stored:'classic' }), null, 'classic stored here: the first frame is already classic');
    assert.equal(await firstSkin(browser, { meta:'{&quot;ots-skin-v1&quot;:&quot;classic&quot;}' }), null, 'classic kept by the local server');
    assert.equal(await firstSkin(browser, { stored:'classic', meta:'{&quot;ots-skin-v1&quot;:&quot;day&quot;}' }), 'day', 'the local server copy wins over this port');
    assert.equal(await firstSkin(browser, { stored:'classic', meta:'{&quot;ots-accent-v1&quot;:&quot;teal&quot;}' }), null, 'the server has no skin yet: this port decides');
    assert.equal(await firstTheme(browser), 'light', 'nothing stored, light system: light');
    assert.equal(await firstTheme(browser, { colorScheme:'dark' }), 'dark', 'following a dark system: the first frame is already dark');
    assert.equal(await firstTheme(browser, { theme:'dark' }), 'dark', 'dark chosen here');
    assert.equal(await firstTheme(browser, { theme:'light', colorScheme:'dark' }), 'light', 'light chosen beats a dark system');
    assert.equal(await firstTheme(browser, { meta:'{&quot;trade-order-system-theme&quot;:&quot;dark&quot;}' }), 'dark', 'dark kept by the local server');
    assert.equal(await firstTheme(browser, { theme:'dark', meta:'{&quot;trade-order-system-theme&quot;:null}' }), 'light', 'the local server cleared it (follow the system): light system wins over the old value here');
    console.log('Day to Day skin test passed.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
