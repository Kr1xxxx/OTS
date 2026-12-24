#!/usr/bin/env node
// 任务的右键菜单：清单、看板、日历和「没定日期」里都能开，鼠标和键盘都行；日期、优先级、挪到、删除各自存对、能撤销；
// 抽屉开着时不开；别处改过、删掉的说清楚；贴着窗口边也放得下。到点提醒：另开一个页面，把页面的钟往前拨。
// 接口用真的存储模块接住（见 helpers/my-tasks-page.js）。
const assert = require('node:assert/strict');
const { myTasksPage } = require('./helpers/my-tasks-page');
const { h } = require('./helpers/board-page');

const at = text => Date.parse(`${text}:00+08:00`);

async function menus() {
  // 2026-12-23 是周三。
  const { page, store, clock, state, writes, errors, open, close } = await myTasksPage({ now:at('2026-12-23T10:30') });
  try {
    const today = clock.now;
    const seed = (title, task = {}) => { clock.now = at('2026-12-10T09:00'); const saved = store.save({ task:{ title, ...task } }).task; clock.now = today; return saved; };
    seed('交报告', { category:'工作', dueOn:'2026-12-23', dueTime:'15:00', repeat:'weekly', priority:2 });
    seed('订车票', { dueOn:'2026-12-30' });
    seed('整理发票', { status:'doing', dueOn:'2026-12-22' });
    seed('学新课');
    seed('换打印机', { priority:1 });
    seed('拍产品图', { status:'done' });
    await open();

    const stored = title => store.list().tasks.find(task => task.title === title);
    const pane = '#page-my-tasks [data-my-task-pane]:not([hidden])';
    const el = title => page.locator(`${pane} [data-my-task-id="${stored(title).id}"]`);
    const menu = page.locator('.board-menu');
    const ready = () => h.settle(page, '.board-menu');
    const rightClick = async title => { await el(title).click({ button:'right' }); await ready(); };
    const button = name => menu.locator('[role^="menuitem"]', { hasText:new RegExp(`^${name}`) });
    const pick = async (title, name) => { await rightClick(title); await button(name).click(); };
    const checked = () => menu.locator('[aria-checked="true"]').allInnerTexts();
    const items = () => menu.locator('[role^="menuitem"]').allInnerTexts().then(list => list.map(text => text.trim()));
    const focusedTask = () => page.evaluate(() => myTaskState.tasks.find(task => task.id === document.activeElement.dataset?.myTaskId)?.title || document.activeElement.tagName);
    const focusedItem = () => page.evaluate(() => document.activeElement.textContent.trim());
    const view = async name => { await page.locator(`[data-my-task-view="${name}"]`).click(); await page.locator(pane).first().waitFor(); };
    const undo = async text => { await h.waitToast(page, text); await h.clickUndo(page, text); };

    // 清单：每一项都在、先后对，现在的那一项有记号。
    await rightClick('交报告');
    assert.deepEqual(await items(), ['今天', '明天', '下周一', '不定日期', '高', '中', '低', '无', '进行中', '已完成', '删除']);
    assert.deepEqual(await checked(), ['今天', '中']);

    // 键盘：← → 在行里走，↑ ↓ 换行；Esc 关掉，焦点回到这一条，抽屉没开。
    assert.equal(await focusedItem(), '今天');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focusedItem(), '明天');
    await page.keyboard.press('ArrowDown');
    assert.equal(await focusedItem(), '中');
    await page.keyboard.press('ArrowDown');
    assert.equal(await focusedItem(), '进行中');
    await page.keyboard.press('ArrowUp');
    assert.equal(await focusedItem(), '高');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await focusedItem(), '无');
    await page.keyboard.press('End');
    assert.equal(await focusedItem(), '删除');
    await page.keyboard.press('Escape');
    assert.deepEqual([await menu.count(), await focusedTask(), writes.length], [0, '交报告', 0]);
    // Shift+F10 和菜单键；开着的时候这一页重画过，关掉照样找得回来。
    for (const key of ['Shift+F10', 'ContextMenu']) {
      await el('订车票').focus();
      await page.keyboard.press(key);
      await ready();
      await page.evaluate(() => { document.getElementById('myTaskList').__html = ''; renderMyTasks(); });
      await page.keyboard.press('Escape');
      assert.deepEqual([await menu.count(), await focusedTask()], [0, '订车票'], key);
    }
    // 点外面、滚动、窗口失焦：都关。
    await rightClick('学新课');
    await page.locator('#myTaskSummary').click();
    assert.equal(await menu.count(), 0);
    await rightClick('学新课');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    assert.deepEqual([await menu.count(), await focusedTask()], [0, '学新课']);
    await page.setViewportSize({ width:1440, height:420 });
    await rightClick('订车票');
    await page.mouse.move(700, 200);
    await page.evaluate(() => [document.scrollingElement, ...document.querySelectorAll('.content, .main')].forEach(node => node?.scrollBy(0, 60)));
    await h.endsOn(() => menu.count(), 0);
    await page.setViewportSize({ width:1440, height:1000 });
    // 点现在的那一项：什么都不存。
    await pick('交报告', '今天');
    await pick('交报告', '中');
    assert.deepEqual([writes.length, await menu.count()], [0, 0]);

    // 日期：改了能撤销，时间和重复还在。不定日期把三样都去掉，撤销都回来。
    await pick('交报告', '下周一');
    await h.endsOn(() => stored('交报告').dueOn, '2026-12-28');
    await undo('改到 12月28日');
    await h.endsOn(() => stored('交报告').dueOn, '2026-12-23');
    await h.clearToasts(page);
    const when = () => { const { dueOn, dueTime, repeat } = stored('交报告'); return [dueOn, dueTime, repeat]; };
    await pick('交报告', '不定日期');
    await h.endsOn(when, ['', '', '']);
    await undo('日期去掉了');
    await h.endsOn(when, ['2026-12-23', '15:00', 'weekly']);
    await h.clearToasts(page);
    // 没有日期的：不定日期是现在的那一项。
    await rightClick('学新课');
    assert.deepEqual(await checked(), ['不定日期', '无']);
    await button('明天').click();
    await h.endsOn(() => stored('学新课').dueOn, '2026-12-24');
    await h.endsOn(focusedTask, '学新课');
    await undo('改到 12月24日');
    await h.endsOn(() => stored('学新课').dueOn, '');
    await h.clearToasts(page);
    // 优先级。撤销只改回优先级，这中间改过的标题留着。
    await pick('订车票', '高');
    await h.endsOn(() => stored('订车票').priority, 3);
    await h.waitToast(page, '优先级改成高');
    await h.holdToast(page, '优先级改成高');
    const ticket = stored('订车票');
    await page.evaluate(task => writeMyTasks('save', { task:{ ...task, note:'靠窗' }, baseUpdatedAt:task.updatedAt }), ticket);
    await h.clickUndo(page, '优先级改成高');
    await h.endsOn(() => [stored('订车票').priority, stored('订车票').note], [0, '靠窗']);
    await h.clearToasts(page);

    // 挪到别的列，撤销回到原来的位置；已完成和点勾选圈一样：重复的长出下一次，撤销收回去。
    const place = title => [stored(title).status, stored(title).position];
    const before = place('订车票');
    await pick('订车票', '进行中');
    await h.endsOn(() => place('订车票'), ['doing', 1]);
    await undo('挪到「进行中」');
    await h.endsOn(() => place('订车票'), before);
    await h.clearToasts(page);
    const id = stored('交报告').id;
    await pick('交报告', '已完成');
    await undo('做完了：交报告 · 下一次 12月30日');
    await h.endsOn(() => store.list().tasks.filter(task => task.title === '交报告').map(task => [task.id, task.status, task.repeat]), [[id, 'todo', 'weekly']]);
    await h.clearToasts(page);
    // 删除，撤销。
    await pick('换打印机', '删除');
    await h.endsOn(() => Boolean(stored('换打印机')), false);
    await undo('已删除：换打印机');
    await h.endsOn(() => stored('换打印机')?.priority, 1);
    await h.clearToasts(page);

    // 做完的：放回去（原来那一列）。
    await page.locator('[data-my-task-action="done"]').click();
    await rightClick('拍产品图');
    assert.deepEqual((await items()).slice(-3), ['放回去（待开始）', '进行中', '删除']);
    await button('放回去').click();
    await h.endsOn(() => stored('拍产品图').status, 'todo');

    // 别处删掉的、改过的、没存成的：各说各的，读回最新的。
    await rightClick('拍产品图');
    const gone = stored('拍产品图');
    store.remove({ id:gone.id, baseUpdatedAt:gone.updatedAt });
    await button('高').click();
    await h.waitToast(page, '这条任务已在别处删掉了');
    await h.endsOn(() => page.locator('#myTaskList', { hasText:'拍产品图' }).count(), 0);
    await rightClick('学新课');
    clock.now += 1000;
    store.save({ task:{ ...stored('学新课'), note:'别处写的' }, baseUpdatedAt:stored('学新课').updatedAt });
    await button('高').click();
    await h.waitToast(page, '这条任务在别处改过');
    assert.deepEqual([stored('学新课').priority, stored('学新课').note], [0, '别处写的']);
    await h.endsOn(() => page.evaluate(() => myTaskState.tasks.find(task => task.title === '学新课').note), '别处写的');
    await pick('学新课', '高');
    await h.endsOn(() => stored('学新课').priority, 3);
    state.broken = true;
    await pick('学新课', '低');
    await h.waitToast(page, '没存进去：磁盘忙');
    state.broken = false;
    await h.clearToasts(page);

    // 抽屉开着、改了一半：菜单不开，改的字还在。窗口要窄到清单右边放不下详情，才有抽屉。
    await page.setViewportSize({ width:1150, height:1000 });
    await page.waitForFunction(() => !myTaskDocked());
    await el('订车票').click();
    await page.locator('#myTaskTitle').fill('订高铁票');
    await el('订车票').dispatchEvent('contextmenu', { bubbles:true, cancelable:true, clientX:300, clientY:300 });
    assert.deepEqual([await menu.count(), await page.locator('#myTaskTitle').inputValue()], [0, '订高铁票']);
    await page.evaluate(() => closeMyTask());
    await page.setViewportSize({ width:1440, height:1000 });

    // 看板：卡片一样；挪过去以后焦点跟着。列的空白处不弹浏览器自带的菜单，也没有这个菜单。
    await view('board');
    await rightClick('订车票');
    assert.deepEqual(await items(), ['今天', '明天', '下周一', '不定日期', '高', '中', '低', '无', '进行中', '已完成', '删除']);
    await button('进行中').click();
    await h.endsOn(() => page.locator('[data-my-task-column="doing"] .board-card-title').allTextContents(), ['整理发票', '订车票']);
    await h.endsOn(focusedTask, '订车票');
    const blank = () => page.locator('[data-my-task-column="doing"]').evaluate(node => node.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true })));
    assert.deepEqual([await blank(), await menu.count()], [false, 0]);

    // 日历：格子里的和「没定日期」里的。贴着右边、底边也整个露在窗口里。
    await view('calendar');
    await rightClick('订车票');
    await button('明天').click();
    await h.endsOn(() => page.locator('[data-my-task-day="2026-12-24"] .my-task-chip').allTextContents(), ['订车票']);
    await rightClick('换打印机');
    const inside = () => menu.evaluate(node => { const box = node.getBoundingClientRect(); return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight; });
    assert.equal(await inside(), true);
    await button('今天').click();
    await h.endsOn(() => stored('换打印机').dueOn, '2026-12-23');
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    for (const [name, width, height] of [['board', 1200, 720], ['calendar', 1200, 720], ['list', 1200, 360], ['list', 390, 720], ['board', 390, 720], ['calendar', 390, 720]]) {
      await page.setViewportSize({ width, height });
      await view(name);
      for (const title of ['整理发票', '学新课']) {
        await rightClick(title);
        assert.equal(await inside(), true, `the menu fits: ${name} ${width}x${height} ${title}`);
        await page.keyboard.press('Escape');
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
}

async function reminders() {
  // 看的是提醒打开的抽屉：窗口窄到清单右边放不下详情（放得下时打开到右边，在 test-my-tasks-split-ui.js）。
  const { page, store, clock, errors, url, close } = await myTasksPage({ now:at('2026-12-23T10:30'), viewport:{ width:1150, height:1000 } });
  try {
    const save = task => store.save({ task }).task;
    save({ title:'早上过了的', dueOn:'2026-12-23', dueTime:'09:00' });
    save({ title:'正好这一分钟的', dueOn:'2026-12-23', dueTime:'10:30' });
    const call = save({ title:'打电话', dueOn:'2026-12-23', dueTime:'10:32' });
    save({ title:'全天的', dueOn:'2026-12-23' });
    save({ title:'已经做完的', dueOn:'2026-12-23', dueTime:'10:32', status:'done' });
    const bill = save({ title:'付电费', dueOn:'2026-12-23', dueTime:'10:40' });
    save({ title:'半夜的', dueOn:'2026-12-24', dueTime:'00:00' });
    ['甲', '乙', '丙', '丁'].forEach(title => save({ title, dueOn:'2026-12-24', dueTime:'08:00' }));
    // 这里的钟连计时器一起管：往前拨，每分钟那一下照样走。读完页面就停在 10:31 整，机器慢也不会自己走过去。
    await page.clock.install({ time:new Date(clock.now) });
    await page.goto(url);
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded && myTaskState.loaded);
    clock.now = at('2026-12-23T10:31');
    await page.clock.pauseAt(new Date(clock.now));
    await page.evaluate(() => setPage('order-list'));
    const toasts = () => page.locator('#toast .toast-item:not(.leaving) .toast-text').allInnerTexts().then(list => list.filter(text => /到时间|先关掉/.test(text)));
    const forward = async ms => { clock.now += ms; await page.clock.runFor(ms); };
    const open = () => page.evaluate(() => document.querySelector('#toast .toast-item.is-info:not(.leaving):last-child .toast-undo').click());
    const minute = 60000;
    const drawer = () => page.evaluate(() => myTaskDraft?.title || '');
    const onPage = () => page.evaluate(() => document.querySelector('.page.active').id);

    // 打开之前过了的不提；到 10:32 整就提，不用等，在别的页也看得到，留得比平常久。
    await forward(minute - 1000);
    assert.deepEqual(await toasts(), []);
    await forward(2000);
    assert.deepEqual([await toasts(), await onPage()], [['到时间了：打电话'], 'page-order-list']);
    await forward(15000);
    assert.deepEqual(await toasts(), ['到时间了：打电话']);
    // 「打开」：到任务页，开着这一条。
    await open();
    assert.deepEqual([await onPage(), await drawer()], ['page-my-tasks', '打电话']);
    await page.evaluate(() => closeMyTask());
    // 只说一次。
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await forward(3 * minute);
    assert.deepEqual(await toasts(), []);
    // 改到一个新的时间：到点再说一次。
    await page.evaluate(task => writeMyTasks('save', { task:{ ...task, dueTime:'10:38' }, baseUpdatedAt:task.updatedAt }), call);
    await forward(3 * minute);
    assert.deepEqual(await toasts(), ['到时间了：打电话']);

    // 别的任务开着、改了一半：先问，继续编辑就什么都不丢。
    await page.evaluate(() => { setPage('my-tasks'); openMyTask(myTaskState.tasks.find(task => task.title === '全天的').id); });
    await page.locator('#myTaskTitle').fill('改了一半');
    await forward(2 * minute);
    assert.deepEqual(await toasts(), ['到时间了：付电费']);
    await open();
    await page.locator('#confirmModal.open').waitFor();
    await page.locator('#confirmCancelBtn').click();
    await forward(1000);
    assert.deepEqual([await drawer(), await page.locator('#myTaskTitle').inputValue()], ['全天的', '改了一半']);
    await page.evaluate(() => closeMyTask());
    // 别的窗口开着：不盖上去，也不换后面的页面，说一声，关掉以后还能从这句话打开。
    await page.evaluate(() => { setPage('order-list'); setModalOpenState('exportModal', true); });
    await page.evaluate(id => openRemindedMyTask(id), bill.id);
    assert.deepEqual([await toasts(), await onPage(), await drawer()], [['先关掉开着的窗口，再打开任务'], 'page-order-list', '']);
    await page.evaluate(() => setModalOpenState('exportModal', false));
    await open();
    assert.deepEqual([await onPage(), await drawer()], ['page-my-tasks', '付电费']);
    await page.evaluate(() => closeMyTask());

    // 电脑睡过去再醒来：错过的补上，跨过半夜也一样；一下子很多条就合成一条。
    clock.now = at('2026-12-24T07:59');
    await page.clock.fastForward(clock.now - await page.evaluate(() => Date.now()));
    assert.deepEqual(await toasts(), ['到时间了：半夜的']);
    await forward(minute + 5000);
    assert.deepEqual(await toasts(), ['到时间了：甲 等 4 条']);
    await open();
    assert.deepEqual([await onPage(), await drawer()], ['page-my-tasks', '']);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
}

(async () => {
  await menus();
  await reminders();
  console.log('my-tasks menu UI: ok');
})().catch(error => { console.error(error); process.exit(1); });
