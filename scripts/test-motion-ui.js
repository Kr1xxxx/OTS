#!/usr/bin/env node
// 动效：列表整块重画时行和卡片从原来的位置滑过去、新的浮现、没了的淡出；打勾；弹窗、抽屉、通知面板淡出；换深浅色；页签滑块；日历翻月。
// 只查不会随样式微调变的事：动了没有、从哪动到哪、状态是不是当场就换好了、动完有没有留下替身。样子靠慢放截图看。
const assert = require('node:assert/strict');
const { h, launchBrowser, openBoard, base, day } = require('./helpers/board-page');
const { myTasksPage } = require('./helpers/my-tasks-page');

const at = text => Date.parse(`${text}:00+08:00`);
// 记下脚本播的每一段动画：对着谁、从什么样子开始、是不是替身。
const record = page => page.evaluate(() => {
  window.played = [];
  const animate = Element.prototype.animate;
  Element.prototype.animate = function (frames, options) {
    const first = Array.isArray(frames) ? frames[0] : frames;
    window.played.push({ text:this.textContent.replace(/\s+/g, ' ').trim().slice(0, 40), id:this.id, ghost:this.classList.contains('ui-ghost'), from:first.transform || '', opacity:first.opacity, pseudo:options.pseudoElement || '' });
    return animate.call(this, frames, options);
  };
});
const played = page => page.evaluate(() => window.played.splice(0));
const ghosts = page => page.evaluate(() => document.querySelectorAll('.ui-ghost').length);
const y = item => Number(/translate\([^,]+, (-?[\d.]+)px\)/.exec(item?.from || '')?.[1]);

async function tasks() {
  const { page, store, clock, state, errors, open, close } = await myTasksPage({ now:at('2026-12-23T10:30') });
  try {
    const seed = (title, task = {}) => { clock.now += 1000; return store.save({ task:{ title, ...task } }).task; };
    ['甲', '乙', '丙'].forEach(title => seed(title, { dueOn:'2026-12-23' }));
    await open();
    await page.waitForFunction(() => document.querySelectorAll('#myTaskList [data-my-task-id]').length === 3 && !document.querySelector('.page-enter'));
    await record(page);
    const row = title => page.locator('#myTaskList [data-my-task-id]').filter({ hasText:title });

    // 打勾：下面的一行从原来的位置往上滑，做完的那条原地淡出，动完不留替身；替身上没有能被找到的 id 和 data-。
    await page.evaluate(() => { window.ghostNames = []; new MutationObserver(list => list.forEach(({ addedNodes }) => addedNodes.forEach(node => { if (node.classList?.contains('ui-ghost')) queueMicrotask(() => window.ghostNames.push(...[node, ...node.querySelectorAll('*')].flatMap(el => el.getAttributeNames()).filter(name => name === 'id' || name.startsWith('data-')))); }))).observe(document.body, { childList:true, subtree:true }); });
    await row('丙').click();
    await row('甲').locator('.my-task-check').click();
    await h.endsOn(() => row('甲').count(), 0);
    let seen = await played(page);
    assert.ok(y(seen.find(item => item.text.startsWith('乙') && !item.ghost)) > 20, JSON.stringify(seen));
    assert.ok(seen.some(item => item.ghost && item.text.startsWith('甲')), JSON.stringify(seen));
    await h.endsOn(() => ghosts(page), 0);
    assert.deepEqual(await page.evaluate(() => window.ghostNames), []);
    // 替身不算清单里的一行：右边的详情按清单的顺序挑下一条。
    assert.deepEqual(await page.evaluate(() => myTaskOrder.map(id => findMyTask(id)?.title)), ['乙', '丙']);

    // 没写进去：勾退回去，行还在，不播。
    state.broken = true;
    await row('乙').locator('.my-task-check').click();
    await h.endsOn(() => page.locator('.my-task-checking').count(), 0);
    state.broken = false;
    assert.deepEqual([await row('乙').count(), (await played(page)).length, store.list().tasks.find(task => task.title === '乙').status === 'done'], [1, 0, false]);

    // 新记一条：浮现。一样的内容再画一次：什么都不动。
    await page.locator('#page-my-tasks .my-tasks-add').first().fill('丁 今天');
    await page.keyboard.press('Enter');
    await h.endsOn(() => row('丁').count(), 1);
    assert.ok((await played(page)).some(item => item.text.startsWith('丁') && item.opacity === 0));
    await page.evaluate(() => renderMyTasks());
    assert.deepEqual(await played(page), []);

    // 换看法：滑块从「清单」出发，新的一块浮上来；再点一次已经选中的，不再播。
    await page.click('[data-my-task-view="calendar"]');
    await h.endsOn(() => page.locator('#page-my-tasks .segment-control.gliding').count(), 1);
    assert.ok(await page.evaluate(() => parseFloat(document.querySelector('.gliding .segment-option.active').style.getPropertyValue('--glide-x')) < 0));
    assert.ok((await played(page)).some(item => item.from === 'translateY(10px)'));
    await h.endsOn(() => page.locator('.gliding').count(), 0);
    await page.click('[data-my-task-view="calendar"]');
    assert.deepEqual(await played(page), []);
    // 翻月：往后翻从右边进来，往前翻从左边。
    await page.click('[data-my-task-month="1"]');
    await page.click('[data-my-task-month="-1"]');
    assert.deepEqual((await played(page)).filter(item => item.id === 'myTaskMonthGrid').map(item => item.from), ['translateX(28px)', 'translateX(-28px)']);
    assert.deepEqual(errors, []);
  } finally { await close(); }
}

async function board() {
  const browser = await launchBrowser();
  try {
    const orders = ['K101', 'K102', 'K103'].map((id, index) => ({ ...base, id, num:id, client:`客户${index + 1}`, stage:'quote', createdAt:day(2 + index), amount:100 }));
    const { page, errors, dialogs } = await openBoard(browser, { orders });
    await page.waitForFunction(() => !document.querySelector('.page-enter'));
    await record(page);

    // 换一列：替身在最上面飞，飞完就没了；飞的时候看板不因为它多出位置。
    const size = () => page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
    const was = await size();
    await page.evaluate(() => { state.orders.find(o => o.id === 'K102').stage = 'production'; renderPipeline(); });
    assert.ok((await played(page)).some(item => item.ghost && item.text.includes('K102')));
    assert.deepEqual(await size(), was);
    assert.equal(await page.locator('[data-id="K102"].board-card').count(), 1);
    await h.endsOn(() => ghosts(page), 0);

    // 抽屉和弹窗：关的当场状态就是关的，只多画一会儿，这一会儿点得到后面的页面。
    const leave = async (selector, close) => {
      const seen = await page.evaluate(([selector, close]) => { (0, eval)(close); const el = document.querySelector(selector); return [el.classList.contains('open') && !el.hidden, el.classList.contains('closing'), getComputedStyle(el).pointerEvents]; }, [selector, close]);
      assert.deepEqual(seen, [false, true, 'none'], selector);
      await page.waitForFunction(selector => { const el = document.querySelector(selector); return !el.classList.contains('closing') && getComputedStyle(el).display === 'none'; }, selector);
    };
    await page.evaluate(() => uiToggleNotifs(true));
    await leave('#notifPanel', 'uiToggleNotifs(false)');
    await page.click('#newOrderBtn');
    await page.waitForSelector('#orderModal.open');
    await leave('#orderModal', 'setModalOpenState(document.getElementById("orderModal"), false)');
    // 关到一半又打开：开着的，不会被上一次的收尾关掉。
    await page.evaluate(() => { uiToggleNotifs(true); uiToggleNotifs(false); uiToggleNotifs(true); });
    await page.waitForTimeout(260);
    assert.equal(await page.locator('#notifPanel').isVisible(), true);
    await page.evaluate(() => uiToggleNotifs(false));
    await page.waitForFunction(() => !document.querySelector('.closing'));

    // 换深浅色：换好了，按钮还能再点回来。
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    await page.click('#themeBtn');
    await h.endsOn(theme, 'dark');
    await page.waitForFunction(() => !document.getAnimations().some(a => a.effect?.pseudoElement?.startsWith('::view-transition')));
    await page.click('#themeBtn');
    await h.endsOn(theme, 'light');
    assert.deepEqual([errors, dialogs], [[], []]);
  } finally { await browser.close(); }
}

tasks().then(board).then(() => console.log('PASS motion'), error => { console.error(error); process.exitCode = 1; });
