#!/usr/bin/env node
// 动效：列表整块重画时行和卡片从原来的位置滑过去、新的浮现、没了的淡出；打勾；弹窗、抽屉、通知面板淡出；换深浅色；页签滑块；日历翻月；侧栏。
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
  // 滑块的 .gliding 只挂 320 毫秒，慢的机器上从外面一遍遍看会整段错过，所以在页面里记。
  window.glides = [];
  new MutationObserver(list => list.forEach(({ target }) => {
    if (target.classList.contains('gliding')) window.glides.push(parseFloat(target.querySelector('.segment-option.active').style.getPropertyValue('--glide-x')));
  })).observe(document.body, { subtree:true, attributes:true, attributeFilter:['class'] });
});
const played = page => page.evaluate(() => window.played.splice(0));
const ghosts = page => page.evaluate(() => document.querySelectorAll('.ui-ghost').length);
// 上一次的都滑完了：滑到一半再重画，会从半路接着滑，那是对的，但不是要量的。
const still = page => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity));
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
    await still(page);
    await page.evaluate(() => renderMyTasks());
    assert.deepEqual(await played(page), []);

    // 右边开着的那一条左右各宽 10px：清单重画时它本来就在原处，不许左右抖。
    assert.equal(await page.locator('#myTaskList .picked').count(), 1);
    await played(page);
    await page.locator('#page-my-tasks .my-tasks-add').first().fill('戊 今天');
    await page.keyboard.press('Enter');
    await h.endsOn(() => row('戊').count(), 1);
    assert.deepEqual((await played(page)).filter(item => Math.abs(parseFloat(item.from.split('(')[1])) > 5), []);

    // 换看法：滑块从「清单」出发，新的一块浮上来；再点一次已经选中的，不再播。
    await page.click('[data-my-task-view="calendar"]');
    await h.endsOn(() => page.evaluate(() => window.glides.length > 0), true);
    assert.ok(await page.evaluate(() => window.glides[0] < 0));
    assert.ok((await played(page)).some(item => item.from === 'translateY(7px)'));
    await h.endsOn(() => page.locator('.gliding').count(), 0);
    await page.click('[data-my-task-view="calendar"]');
    assert.deepEqual(await played(page), []);
    // 翻月：往后翻从右边进来，往前翻从左边；动的是格子里的内容，月历本身不动。
    await page.click('[data-my-task-month="1"]');
    await page.click('[data-my-task-month="-1"]');
    const turned = await played(page);
    assert.deepEqual([...new Set(turned.map(item => item.from).filter(from => from.startsWith('translateX')))], ['translateX(16px)', 'translateX(-16px)']);
    assert.equal(turned.some(item => item.id === 'myTaskMonthGrid'), false);
    // 月底和下月初两页都有：这几天的任务跟着整页走，不从最下一行飞到最上一行。
    await page.evaluate(() => {
      const month = document.getElementById('myTaskMonthGrid').dataset.month;
      myTaskState.tasks.forEach(task => { task.dueOn = `${subscriptionMonthShift(month, 1)}-01`; });
      renderMyTasks();
    });
    assert.ok(await page.locator('#myTaskMonthGrid .out [data-my-task-id]').count());
    await still(page);
    await played(page);
    await page.click('[data-my-task-month="1"]');
    assert.deepEqual((await played(page)).filter(item => item.from.startsWith('translate(')), []);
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

    // 侧栏：高亮一次就滑到收放完以后的位置，不先滑到旧位置；二级菜单的紫线从上一项过来；换到别的大项图标弹一下。
    const aim = () => page.evaluate(() => document.querySelector('.nav-glide').style.transform);
    const settled = () => page.waitForFunction(() => {
      const [glide, item] = ['.nav-glide', '.sidebar .nav-item.active'].map(selector => document.querySelector(selector).getBoundingClientRect());
      return Math.abs(glide.top - item.top) < 1 && !document.querySelector('.sidebar').getAnimations({ subtree:true }).some(a => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity);
    });
    for (const target of ['amount', 'subscriptions', 'platform', 'subs-history', 'settings', 'targets']) {
      await page.evaluate(name => setPage(name), target);
      const first = await aim();
      await settled();
      assert.equal(await aim(), first, target);
      assert.ok((await played(page)).some(item => item.from === 'scale(.7)'), target);
    }
    await page.evaluate(() => setPage('amount'));
    assert.deepEqual((await played(page)).filter(item => item.pseudo === '::before' || item.from === 'scale(.7)').map(item => [item.text, item.pseudo, item.from.startsWith('translateY(')]), [['金额统计', '::before', true]]);
    await page.evaluate(() => setPage('dashboard'));
    await settled();
    await page.waitForFunction(() => !document.querySelector('.page-enter'));

    // 换一列：替身在最上面飞，飞完就没了；飞的时候看板不因为它多出位置。
    const size = () => page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
    const was = await size();
    await page.evaluate(() => { state.orders.find(o => o.id === 'K102').stage = 'production'; renderPipeline(); });
    assert.ok((await played(page)).some(item => item.ghost && item.text.includes('K102')));
    assert.deepEqual(await size(), was);
    assert.equal(await page.locator('[data-id="K102"].board-card').count(), 1);
    await h.endsOn(() => ghosts(page), 0);

    await still(page);
    // 被自己那一列滚出去的卡片不在页面别的地方飞过、淡出。
    await page.evaluate(() => {
      const [first] = state.orders;
      for (let i = 0; i < 24; i++) state.orders.push({ ...first, id:`M${i}`, num:`M${i}`, stage:'quote' });
      renderPipeline();
    });
    await still(page);
    const hidden = await page.evaluate(() => {
      const list = document.querySelector('#pipeline .board-card[data-id="M0"]').parentElement;
      const card = list.querySelector('.board-card');
      list.scrollTop = card.offsetHeight + 12;
      const box = card.getBoundingClientRect();
      const above = box.bottom < list.getBoundingClientRect().top && box.bottom > 0;
      window.played.length = 0;
      state.orders.find(o => o.id === card.dataset.id).stage = 'production';
      renderPipeline();
      return [above, window.played.filter(item => item.ghost).length];
    });
    assert.deepEqual(hidden, [true, 0]);

    // 关抽屉：淡出的时候内容停在原来滚到的地方，收完再回顶。
    await page.evaluate(() => { openOrderDetail('K101'); });
    await page.waitForFunction(() => { const el = document.querySelector('#orderDetailDrawer.open'); return el && !el.getAnimations({ subtree:true }).some(a => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity); });
    const scrolled = await page.evaluate(() => {
      const box = [...document.querySelectorAll('#orderDetailDrawer .modal-body, #orderDetailDrawer .drawer')].find(el => { el.scrollTop = 40; return el.scrollTop > 0; });
      const was = box?.scrollTop;
      closeOrderDetail();
      return box ? box.scrollTop - was : 'nothing scrolls';
    });
    assert.equal(scrolled, 0);
    await page.waitForFunction(() => !document.querySelector('.closing'));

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

    // 换深浅色：换好了，按钮还能再点回来；颜色还在铺开时点别的，也算数。
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    // 选了当场就记下：马上关掉软件也不丢。连点两下回到原来的。
    assert.deepEqual(await page.evaluate(() => { const kept = () => localStorage.getItem('trade-order-system-theme'); toggleTheme(); const once = kept(); toggleTheme(); return [once, kept()]; }), ['dark', 'light']);
    await h.frames(page);
    assert.equal(await theme(), 'light');
    await page.click('#themeBtn');
    await h.endsOn(theme, 'dark');
    await page.waitForFunction(() => !document.getAnimations().some(a => a.effect?.pseudoElement?.startsWith('::view-transition')));
    await page.click('#themeBtn');
    await h.endsOn(theme, 'light');
    const box = await page.locator('#newOrderBtn').boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForSelector('#orderModal.open');
    assert.deepEqual([errors, dialogs], [[], []]);
  } finally { await browser.close(); }
}

tasks().then(board).then(() => console.log('PASS motion'), error => { console.error(error); process.exitCode = 1; });
