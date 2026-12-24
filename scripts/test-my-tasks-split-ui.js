#!/usr/bin/env node
// 任务页的清单和右边常驻的任务详情：多宽放得下、放不下还是弹出抽屉、挑哪一条、↑ ↓、保存和放弃修改、删除以后看哪一条、
// 清单里改了正开着的那一条、没保存就走开（换一条、换看板、换页、窗口变窄）、每分钟重画、不出横向滚动、提示条不盖住按钮、没读出来。
// 抽屉本身在 test-my-tasks-ui.js。接口用真的存储模块（内存里的 SQLite）接住。
const assert = require('node:assert/strict');
const { h } = require('./helpers/board-page');
const { myTasksPage } = require('./helpers/my-tasks-page');

const at = text => Date.parse(`${text}:00+08:00`);

(async () => {
  // 2026-12-23 是周三。
  const { page, store, clock, state, writes, errors, open, close } = await myTasksPage({ now:at('2026-12-23T10:30') });
  try {
    const seed = (title, task = {}) => { clock.now += 1000; return store.save({ task:{ title, ...task } }).task; };
    seed('甲', { category:'工作', dueOn:'2026-12-22', note:'甲的备注' });
    seed('乙', { category:'工作', dueOn:'2026-12-23', dueTime:'14:00' });
    seed('丙', { category:'个人', dueOn:'2026-12-23', subtasks:[{ title:'第一步' }, { title:'第二步' }] });
    seed('丁', { category:'个人', dueOn:'2026-12-25', repeat:'weekly' });
    seed('戊');
    seed('做过的', { status:'done' });
    // 页头、清单、详情里能碰到的几样。
    const row = title => page.locator('#myTaskList [data-my-task-id]').filter({ has:page.locator('.task-title', { hasText:new RegExp(`^${title}$`) }) });
    const pane = page.locator('#myTaskSlot > .subs-drawer');
    const field = name => page.locator(`#myTask${name}`);
    const view = name => page.locator(`[data-my-task-view="${name}"]`);
    const stored = title => store.list().tasks.find(task => task.title === title);
    const picked = () => page.locator('#myTaskList [aria-current="true"] .task-title').allInnerTexts();
    // 右边开着哪一条（没有右边是 null）；抽屉开着没有。
    const shown = () => page.evaluate(() => document.querySelector('#myTaskSlot:not([hidden]) > .subs-drawer:not([hidden])') && document.getElementById('myTaskTitle').value);
    const drawerOpen = () => page.evaluate(() => document.getElementById('myTaskDrawer').classList.contains('open'));
    const onRow = () => page.evaluate(() => document.activeElement.closest('#myTaskList [data-my-task-id]')?.querySelector('.task-title').textContent || '');
    const unsaved = () => page.evaluate(() => otsUnsavedForms());
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const width = value => page.setViewportSize({ width:value, height:1000 });
    const menuDelete = async () => {
      await field('More').click();
      await h.settle(page, '.board-menu');
      await page.locator('.board-menu [role="menuitem"]', { hasText:'删除' }).click();
    };

    // 宽窗口：右边放着清单的第一条，不是弹窗。
    await open();
    await h.endsOn(shown, '甲');
    assert.deepEqual([await picked(), await drawerOpen(), await field('Note').inputValue()], [['甲'], false, '甲的备注']);
    assert.deepEqual(await pane.evaluate(el => [el.getAttribute('role'), el.getAttribute('aria-label'), el.hasAttribute('aria-modal'), el.closest('[aria-hidden="true"]')]), ['region', '任务详情', false, null]);
    assert.equal(await pane.locator('[data-my-task-close]').isVisible(), false);
    assert.deepEqual([await field('Save').isDisabled(), await field('Discard').isVisible(), await unsaved()], [true, false, []]);
    const boxes = () => page.evaluate(() => ['.my-tasks-left', '#myTaskSlot'].map(selector => { const box = document.querySelector(selector).getBoundingClientRect(); return { left:box.left, right:box.right, top:box.top, width:box.width, bottom:box.bottom }; }));
    const [left, right] = await boxes();
    assert.ok(Math.abs(left.top - right.top) < 1 && left.right < right.left && left.width >= 400 && left.width <= 680 && right.width >= 400, JSON.stringify([left, right]));
    assert.ok(right.bottom <= 1000, 'the buttons are inside the window without scrolling');

    // 点一条、回车、空格、↑ ↓：右边换过去，焦点留在清单这一条上。到头了不动。
    await row('丙').click();
    await h.endsOn(shown, '丙');
    assert.deepEqual([await onRow(), await picked()], ['丙', ['丙']]);
    await page.keyboard.press('ArrowDown');
    await h.endsOn(shown, '丁');
    assert.equal(await onRow(), '丁');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await h.endsOn(shown, '乙');
    assert.deepEqual([await onRow(), await picked()], ['乙', ['乙']]);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await h.endsOn(shown, '甲');
    assert.equal(await onRow(), '甲');
    await row('戊').focus();
    await page.keyboard.press('Enter');
    await h.endsOn(shown, '戊');
    await row('乙').focus();
    await page.keyboard.press(' ');
    await h.endsOn(shown, '乙');
    // Esc 什么都不关。
    await field('Note').fill('带样品');
    await page.keyboard.press('Escape');
    assert.deepEqual([await shown(), await field('Note').inputValue(), await page.locator('#confirmModal.open').count()], ['乙', '带样品', 0]);

    // 改过：能保存、能放弃，退出软件前也算没保存。放弃就回到存着的样子。
    assert.deepEqual([await unsaved(), await field('Save').isDisabled(), await field('Discard').innerText()], [['任务 乙'], false, '放弃修改']);
    assert.equal(await page.evaluate(() => otsFlushBeforeQuit()), false);
    await field('Discard').click();
    assert.deepEqual([await field('Note').inputValue(), await unsaved(), await field('Save').isDisabled(), await field('Discard').isVisible()], ['', [], true, false]);
    assert.equal(writes.length, 0);
    // 保存：还在这一条，又变成没改过的样子。多打的空白、没按回车的那一步都算存好了。
    await field('Note').fill('带样品\t和报价  ');
    await field('StepNew').fill('先打电话');
    await field('Save').click();
    await h.waitToast(page, '已改好：乙');
    await h.endsOn(unsaved, []);
    assert.deepEqual([await shown(), await picked(), await field('Save').isDisabled(), stored('乙').note], ['乙', ['乙'], true, '带样品 和报价']);
    assert.deepEqual([await page.locator('#myTaskSteps input').evaluateAll(els => els.map(el => el.value)), await field('StepNew').inputValue()], [['先打电话'], '']);
    // 提示条不盖住「保存」。
    await h.settle(page, '#toast .toast-item');
    assert.ok(await page.evaluate(() => document.querySelector('#toast .toast-item').getBoundingClientRect().bottom <= document.querySelector('#myTaskSlot .subs-df').getBoundingClientRect().top));
    await h.clearToasts(page);

    // 没保存就换一条：能存的先存好再换；连着点两条，停在最后点的。
    await field('Title').fill('乙二');
    await row('丙').click();
    await row('丁').click();
    await h.waitToast(page, '已改好：乙二');
    await h.endsOn(shown, '丁');
    assert.deepEqual([stored('乙二').note, await picked(), await onRow()], ['带样品 和报价', ['丁'], '丁']);
    await h.clearToasts(page);
    // 不能存的：留在这一条，写着哪里不对。没存成的也留着。
    await field('Title').fill('');
    await row('丙').click();
    assert.deepEqual([await shown(), await picked(), await field('Error').innerText()], ['', ['丁'], '请写标题']);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'myTaskTitle');
    await field('Title').fill('丁二');
    state.broken = true;
    await row('丙').click();
    await h.endsOn(() => field('Error').innerText(), '磁盘忙');
    assert.deepEqual([await shown(), await picked(), await unsaved()], ['丁二', ['丁'], ['任务 丁']]);
    state.broken = false;
    await field('Discard').click();
    assert.deepEqual([await shown(), await field('Error').innerText()], ['丁', '']);
    // 没存成、再按一次存成了：上一次的错不留着。
    await field('Note').fill('再存一次');
    state.broken = true;
    await field('Save').click();
    await h.endsOn(() => field('Error').innerText(), '磁盘忙');
    state.broken = false;
    await field('Save').click();
    await h.endsOn(unsaved, []);
    assert.deepEqual([stored('丁').note, await field('Error').innerText()], ['再存一次', '']);
    await field('Note').fill('');
    await field('Save').click();
    await h.endsOn(unsaved, []);
    await h.clearToasts(page);

    // 备注写了一半，在清单里把这一条打了勾：字还在，再保存两样都有，不说「别处改过」。会重复的留在做完的这一条。
    await field('Note').click();
    await page.keyboard.type('写了一半');
    await row('丁').locator('.my-task-check').click();
    await h.waitToast(page, '做完了：丁');
    const finished = () => store.list().tasks.find(task => task.title === '丁' && task.status === 'done');
    assert.deepEqual([await field('Note').inputValue(), await page.locator('#myTaskStatus [aria-pressed="true"]').innerText(), await page.locator('#myTaskRepeat [aria-pressed="true"]').innerText()], ['写了一半', '已完成', '不重复']);
    await field('Save').click();
    await h.waitToast(page, '已改好：丁');
    assert.deepEqual([finished().note, await field('Error').innerText(), await shown(), await unsaved()], ['写了一半', '', '丁', []]);
    store.remove({ id:finished().id, baseUpdatedAt:finished().updatedAt });
    await h.clearToasts(page);

    // 打勾不换右边；打勾还没存完就按保存，也不冲突。
    await row('丙').click();
    await h.endsOn(shown, '丙');
    await row('甲').locator('.my-task-check').click();
    await h.waitToast(page, '做完了：甲');
    assert.equal(await shown(), '丙');
    await h.clickUndo(page, '做完了：甲');
    await row('甲').waitFor();
    await h.clearToasts(page);
    await field('Note').fill('丙的备注');
    await page.evaluate(() => { toggleMyTask(myTaskDraft.id); document.getElementById('myTaskSave').click(); });
    await h.waitToast(page, '已改好：丙');
    assert.deepEqual([stored('丙').note, stored('丙').status, await field('Error').innerText()], ['丙的备注', 'done', '']);
    await page.evaluate(() => toggleMyTask(myTaskDraft.id));
    await row('丙').waitFor();
    await h.clearToasts(page);

    // 别的窗口加了看板的一列、把这一条挪过去：「做到哪了」跟着有这一列。
    clock.now += 1000;
    const column = store.saveColumn({ column:{ name:'等回复' } }).column;
    store.move({ id:stored('丙').id, status:column.id, index:0 });
    await page.evaluate(() => loadMyTasks());
    await h.endsOn(() => page.locator('#myTaskStatus [aria-pressed="true"]').allInnerTexts(), ['等回复']);

    // 别的窗口改了别的几项：没动过的换成新的，正在改的留着；正在打字的那一格光标不动。
    await field('Title').click();
    await page.evaluate(() => document.getElementById('myTaskTitle').setSelectionRange(0, 0));
    await page.keyboard.type('大');
    clock.now += 1000;
    const other = stored('丙');
    store.save({ task:{ ...other, note:'别处写的', priority:3, category:'家里', subtasks:other.subtasks.slice(0, 1) }, baseUpdatedAt:other.updatedAt });
    await page.evaluate(() => loadMyTasks());
    await h.endsOn(() => field('Note').inputValue(), '别处写的');
    assert.deepEqual([await field('Title').inputValue(), await page.evaluate(() => [document.activeElement.id, document.activeElement.selectionStart]), await page.locator('#myTaskSteps input').count(),
      await page.locator('#myTaskPriority [aria-pressed="true"]').innerText(), await page.locator('#myTaskCategories [aria-pressed="true"]').innerText()], ['大丙', ['myTaskTitle', 1], 1, '高', '家里']);
    // 还没读到就存：说清楚，教人放弃再改。
    const newer = stored('丙');
    clock.now += 1000;
    store.save({ task:{ ...newer, note:'别处又写的' }, baseUpdatedAt:newer.updatedAt });
    await field('Save').click();
    await h.endsOn(() => field('Error').innerText(), '这条任务在别处改过，已读回最新的，请点「放弃修改」再改一次');
    await h.endsOn(() => field('Note').inputValue(), '别处又写的');
    await field('Discard').click();
    assert.deepEqual([await shown(), await field('Error').innerText()], ['丙', '']);
    // 改了一半，这一条在别处删掉了：字留着，存的时候说；放弃就看别的。
    await field('Note').fill('来不及了');
    const lost = stored('丙');
    store.remove({ id:lost.id, baseUpdatedAt:lost.updatedAt });
    await page.evaluate(() => loadMyTasks());
    await row('丙').waitFor({ state:'detached' });
    assert.equal(await field('Note').inputValue(), '来不及了');
    await field('Save').click();
    await h.endsOn(() => field('Error').innerText(), '这条任务已在别处删掉了');
    await field('Discard').click();
    await h.endsOn(async () => (await picked()).length, 1);
    await page.evaluate(task => restoreMyTask(task), lost);
    await row('丙').waitFor();
    await h.clearToasts(page);

    // 删除：接着看原来在它下面的一条；最后一条删掉看上面的。撤销照旧。
    assert.deepEqual(await page.locator('#myTaskList .task-title').allInnerTexts(), ['甲', '乙二', '丙', '丁', '戊']);
    await row('丙').click();
    await h.endsOn(shown, '丙');
    await menuDelete();
    await h.waitToast(page, '已删除：丙');
    await h.endsOn(shown, '丁');
    await h.clickUndo(page, '已删除：丙');
    await row('丙').waitFor();
    assert.equal(await shown(), '丁');
    await h.clearToasts(page);
    // 右键删掉正改了一半的这一条：一样接着看下一条，不留着已经没有的；撤销回来的是存着的样子。
    await row('丙').click();
    await h.endsOn(shown, '丙');
    await field('Note').fill('改了一半');
    await row('丙').click({ button:'right' });
    await h.settle(page, '.my-task-menu');
    await page.locator('.my-task-menu button', { hasText:'删除' }).click();
    await h.waitToast(page, '已删除：丙');
    await h.endsOn(shown, '丁');
    assert.deepEqual([await picked(), await unsaved()], [['丁'], []]);
    await h.clickUndo(page, '已删除：丙');
    await row('丙').waitFor();
    await h.clearToasts(page);
    await row('戊').click();
    await h.endsOn(shown, '戊');
    await menuDelete();
    await h.waitToast(page, '已删除：戊');
    await h.endsOn(shown, '丁');
    await h.clearToasts(page);

    // 按分类看、搜：开着的那条不在里面了，换成第一条；改了一半的不换。记一条不换。
    const filter = name => page.locator('#myTaskFilter [data-my-task-filter]', { hasText:name });
    await filter('工作').click();
    await h.endsOn(shown, '甲');
    await field('Note').fill('改了一半');
    await field('Search').fill('乙');
    assert.deepEqual([await shown(), await field('Note').inputValue(), await picked()], ['甲', '改了一半', []]);
    await field('Discard').click();
    await h.endsOn(shown, '乙二');
    await field('Add').fill('搜不到的新事');
    await field('Add').press('Enter');
    await h.waitToast(page, '记下了：搜不到的新事');
    assert.equal(await shown(), '乙二');
    // 从提示里打开筛掉的一条：左边也跟着看得见。
    await page.locator('#toast .toast-undo', { hasText:'打开' }).click();
    await h.endsOn(shown, '搜不到的新事');
    assert.deepEqual([await picked(), await field('Search').inputValue(), await drawerOpen()], [['搜不到的新事'], '', false]);
    await field('Search').fill('没有这个');
    assert.deepEqual([await shown(), await field('SlotEmpty').innerText()], [null, '点左边的一条任务，在这里看和改。']);
    await field('Search').fill('');
    await filter('全部').click();
    await h.clearToasts(page);

    // 到点提醒里的「打开」：在别的页也一样，回到任务页，开在右边。
    await page.evaluate(() => setPage('order-list'));
    await page.evaluate(id => openRemindedMyTask(id), stored('丁').id);
    await h.endsOn(shown, '丁');
    assert.deepEqual([await picked(), await drawerOpen()], [['丁'], false]);

    // 右键菜单能用，改的是右边这一条的话右边跟着变。
    await row('甲').click();
    await row('甲').click({ button:'right' });
    await h.settle(page, '.my-task-menu');
    await page.locator('.my-task-menu button', { hasText:/^高$/ }).click();
    await h.endsOn(() => page.locator('#myTaskPriority [aria-pressed="true"]').innerText(), '高');
    assert.deepEqual(await unsaved(), []);

    // 每分钟重画：打了一半的字、焦点、滚到哪都不动。
    await field('Note').click();
    await page.keyboard.type('半句');
    const still = () => page.evaluate(() => [document.activeElement.id, document.getElementById('myTaskNote').value, document.getElementById('myTaskForm').scrollTop]);
    await page.setViewportSize({ width:1440, height:620 });
    await page.evaluate(() => { document.getElementById('myTaskForm').scrollTop = 40; });
    const before = await still();
    assert.equal(before[2], 40);
    clock.now += 60000;
    await page.clock.setFixedTime(new Date(clock.now));
    await page.evaluate(() => renderMyTasks());
    assert.deepEqual(await still(), before);
    await page.evaluate(() => document.querySelector('#myTaskCategories [data-value="工作"]').focus());
    await page.evaluate(() => renderMyTasks());
    assert.equal(await page.evaluate(() => document.activeElement.dataset.value), '工作');
    await width(1440);
    await field('Discard').click();

    // 换到看板：没保存的先存好；回到清单还是这一条。看板上点一条是抽屉。
    await field('Title').fill('甲二');
    await view('board').click();
    await h.waitToast(page, '已改好：甲二');
    await h.endsOn(unsaved, []);
    assert.deepEqual([await shown(), await drawerOpen(), Boolean(stored('甲二'))], [null, false, true]);
    await page.locator('#myTaskBoard .board-card', { hasText:'乙二' }).click();
    await h.endsOn(drawerOpen, true);
    assert.equal(await page.locator('#myTaskDrawer > [role="dialog"][aria-modal="true"]').count(), 1);
    await h.settle(page, '#myTaskDrawer .subs-drawer');
    await page.keyboard.press('Escape');
    await h.endsOn(drawerOpen, false);
    await view('list').click();
    await h.endsOn(shown, '乙二');
    await h.clearToasts(page);
    // 不能存的：在抽屉里接着改。
    await field('Title').fill('');
    await view('board').click();
    await h.endsOn(drawerOpen, true);
    assert.deepEqual([await field('Error').innerText(), await field('Title').inputValue(), await unsaved()], ['请写标题', '', ['任务 乙二']]);
    await field('Title').fill('乙三');
    await field('Save').click();
    await h.endsOn(drawerOpen, false);
    assert.ok(stored('乙三'));
    await view('list').click();
    await h.endsOn(shown, '乙三');
    // 换到别的页：一样。没存成的也在抽屉里。
    await field('Note').fill('走之前写的');
    await page.locator('.nav-item[data-page="order-list"]').click();
    await h.endsOn(() => stored('乙三').note, '走之前写的');
    await h.endsOn(unsaved, []);
    assert.equal(await drawerOpen(), false);
    await page.locator('.nav-item[data-page="my-tasks"]').click();
    await h.endsOn(shown, '乙三');
    state.broken = true;
    await field('Note').fill('存不进去的');
    await page.evaluate(() => setPage('order-list'));
    await h.endsOn(drawerOpen, true);
    assert.deepEqual([await field('Error').innerText(), await field('Note').inputValue()], ['磁盘忙', '存不进去的']);
    state.broken = false;
    await h.settle(page, '#myTaskDrawer .subs-drawer');
    await field('Save').click();
    await h.endsOn(drawerOpen, false);
    assert.equal(stored('乙三').note, '存不进去的');
    await page.evaluate(() => setPage('my-tasks'));
    await h.endsOn(shown, '乙三');
    await h.clearToasts(page);

    // 窗口变窄：右边收起来，点一条是抽屉；抽屉开着、改了一半再拉宽，接着在右边改；没保存的变窄时先存好。
    // 多留 20px：窗口有占地方的滚动条时，内容会窄一点。
    const limit = await page.evaluate(() => 20 + myTaskDockWidth + innerWidth - document.getElementById('page-my-tasks').clientWidth);
    await width(limit - 60);
    await h.endsOn(shown, null);
    assert.equal(await drawerOpen(), false);
    await row('丙').click();
    await h.endsOn(drawerOpen, true);
    assert.deepEqual([await field('Title').inputValue(), await field('Discard').isVisible(), await field('Save').isDisabled(), await page.locator('#myTaskDrawer [data-my-task-close]').isVisible()], ['丙', false, false, true]);
    await field('Title').fill('丙二');
    await width(limit);
    await h.endsOn(shown, '丙二');
    assert.deepEqual([await drawerOpen(), await unsaved(), await picked(), await overflow()], [false, ['任务 丙'], ['丙'], 0]);
    const [narrowLeft, narrowRight] = await boxes();
    assert.ok(narrowLeft.width >= 400 && narrowRight.width >= 400, JSON.stringify([narrowLeft, narrowRight]));
    await width(limit - 60);
    await h.endsOn(() => Boolean(stored('丙二')), true);
    await h.endsOn(unsaved, []);
    assert.deepEqual([await shown(), await drawerOpen()], [null, false]);
    await width(limit);
    await h.endsOn(shown, '丙二');
    await field('Due').fill('');
    await field('Title').fill('');
    await width(limit - 60);
    await h.endsOn(drawerOpen, true);
    assert.equal(await field('Error').innerText(), '请写标题');
    await width(1440);
    await h.endsOn(shown, '');
    await field('Discard').click();
    assert.equal(await overflow(), 0);

    // 抽屉里改了一半，点提示里的「打开」去看刚记的另一条：先问，字不丢。
    await width(limit - 60);
    await h.endsOn(shown, null);
    await filter('工作').click();
    await field('Add').fill('别的分类的事 #个人');
    await field('Add').press('Enter');
    await h.waitToast(page, '记下了：别的分类的事');
    await h.holdToast(page, '记下了：别的分类的事');
    await row('甲二').click();
    await h.endsOn(drawerOpen, true);
    await field('Note').fill('抽屉里写了一半');
    await page.locator('#toast .toast-undo', { hasText:'打开' }).click();
    await page.locator('#confirmModal.open').waitFor();
    await page.locator('#confirmCancelBtn').click();
    await page.locator('#confirmModal.open').waitFor({ state:'detached' });
    assert.deepEqual([await drawerOpen(), await field('Title').inputValue(), await field('Note').inputValue()], [true, '甲二', '抽屉里写了一半']);
    await field('Save').click();
    await h.endsOn(drawerOpen, false);
    await filter('全部').click();
    await width(1440);
    await h.endsOn(async () => (await picked()).length, 1);
    await h.clearToasts(page);

    // 清单很长：往下滚，详情停在顶栏下面，按钮还在窗口里。
    for (let index = 1; index <= 30; index += 1) seed(`以后的事 ${index}`);
    await page.evaluate(() => loadMyTasks());
    await row('以后的事 30').waitFor();
    await page.evaluate(() => window.scrollTo(0, 900));
    await page.waitForFunction(() => window.scrollY > 600);
    assert.ok(await page.evaluate(() => {
      const box = document.getElementById('myTaskSlot').getBoundingClientRect();
      return box.top >= document.querySelector('.topbar').getBoundingClientRect().bottom && box.bottom <= innerHeight;
    }));
    // 滚下去以后按钮条比没滚动时高：提示条在哪儿都不盖住它。
    await page.evaluate(() => toast('滚着的时候的提示'));
    await h.settle(page, '#toast .toast-item');
    for (const y of [900, 0]) {
      await page.evaluate(top => window.scrollTo({ top, behavior:'instant' }), y);
      await page.waitForFunction(y => y ? window.scrollY > 600 : window.scrollY === 0, y);
      const [tip, foot] = await page.evaluate(() => ['#toast .toast-item', '#myTaskSlot .subs-df'].map(selector => { const { top, bottom } = document.querySelector(selector).getBoundingClientRect(); return { top, bottom }; }));
      assert.ok(tip.bottom <= foot.top, `scrolled to ${y}: ${JSON.stringify([tip, foot])}`);
    }

    // 打开这一页时任务没读出来：右边不放一张空的、存不了的表单；读出来就有了。
    state.broken = true;
    await page.reload();
    await page.locator('#myTaskPageError', { hasText:'磁盘忙' }).waitFor();
    assert.deepEqual([await page.evaluate(() => myTaskDocked()), await field('Form').isVisible(), await field('Save').isVisible()], [true, false, false]);
    state.broken = false;
    await page.evaluate(() => loadMyTasks());
    await h.endsOn(async () => (await picked()).length, 1);
    assert.equal(await field('Form').isVisible(), true);

    // 直接打开这一页：也在右边。一条任务都没有：两边各一句话；记下第一条就看它，接着记的不换。
    await page.reload();
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded && myTaskState.loaded);
    await h.endsOn(async () => (await picked()).length, 1);
    store.list().tasks.forEach(task => store.remove({ id:task.id, baseUpdatedAt:task.updatedAt }));
    await page.evaluate(() => loadMyTasks());
    await h.endsOn(shown, null);
    assert.equal(await field('SlotEmpty').innerText(), '还没有任务。在左边打一行字，回车就记下。');
    for (const title of ['第一条', '第二条']) {
      await field('Add').fill(title);
      await field('Add').press('Enter');
      await row(title).waitFor();
    }
    assert.deepEqual([await shown(), await picked()], ['第一条', ['第一条']]);
    assert.deepEqual(errors, []);
    console.log('my-tasks split: ok');
  } finally {
    await close();
  }
})().catch(error => { console.error(error); process.exit(1); });
