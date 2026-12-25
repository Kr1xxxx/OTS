#!/usr/bin/env node
// 任务页的分类和分组：分类按钮的「⋯」和右键菜单、原地改名（回车、Esc、输入法选字的回车、点到别处）、撤销、改成已有的并进去、
// 删除；改名以后正在看的分类、抽屉里的分类跟着变；没有分类时的「工作」「个人」；清单按时间、优先级、分类分组，下次打开还在。
// 接口用真的存储模块接住（见 helpers/my-tasks-page.js）。
const assert = require('node:assert/strict');
const { myTasksPage } = require('./helpers/my-tasks-page');
const { h } = require('./helpers/board-page');
const { inputMethod } = require('./helpers/input-method');

const at = text => Date.parse(`${text}:00+08:00`);

(async () => {
  // 2026-12-23 是周三。
  const { page, store, clock, state, writes, errors, open, close } = await myTasksPage({ now:at('2026-12-23T10:30') });
  try {
    const seed = (title, task = {}) => { clock.now += 1000; return store.save({ task:{ title, ...task } }).task; };
    seed('没分类的一条');
    await open();

    const chip = name => page.locator('#myTaskFilter').getByRole('button', { name, exact:true });
    const chips = () => page.locator('#myTaskFilter [data-my-task-filter]').allInnerTexts();
    const active = () => page.locator('#myTaskFilter [data-my-task-filter].active').innerText();
    const more = page.locator('#myTaskFilter .my-task-category-more:visible');
    const input = page.locator('.my-task-category-input');
    const menu = page.locator('.board-menu');
    const focused = () => page.evaluate(() => document.activeElement.dataset.myTaskFilter ?? document.activeElement.className);
    const pick = async action => {
      await h.settle(page, '.board-menu');
      await menu.locator('[role="menuitem"]', { hasText:action }).click();
    };
    const confirmBox = async (button, text) => {
      await page.waitForFunction(() => document.getElementById('confirmModal').classList.contains('open'));
      await h.settle(page, '#confirmModal');
      if (text) assert.match(await page.locator('#confirmModal').innerText(), text);
      await page.locator('#confirmModal button', { hasText:button }).click();
      await page.waitForFunction(() => !document.getElementById('confirmModal').classList.contains('open'));
    };
    const undo = () => page.locator('#toast .toast-undo', { hasText:'撤销' }).last().click();
    const categoryOf = title => store.list().tasks.find(task => task.title === title).category;
    const list = () => page.locator('#myTaskList').evaluate(el => [...el.children].filter(row => !row.matches('.ui-ghost')).map(row => row.matches('.task')
      ? row.querySelector('.task-title > span').textContent : (row.querySelector('span') || row).textContent.trim()));

    // 一条都没有分类：先给「工作」「个人」，它们没有东西可改，没有「⋯」，右键也没有菜单。
    assert.deepEqual(await chips(), ['全部', '工作', '个人']);
    await chip('工作').click();
    assert.equal(await more.count(), 0);
    await chip('工作').click({ button:'right' });
    assert.equal(await menu.count(), 0);
    await chip('全部').click();

    // 有任务用着的才在，先用过的在前；「工作」「个人」也一样。
    seed('验货', { category:'工厂', dueOn:'2026-12-22', priority:1 });
    seed('报价单', { category:'工作', dueOn:'2026-12-24', dueTime:'15:00', priority:3 });
    seed('打样', { category:'工厂', dueOn:'2026-12-24', priority:3 });
    seed('回邮件', { category:'工作', dueOn:'2026-12-24', dueTime:'09:00', priority:3 });
    seed('整理相册', { category:'家里' });
    seed('寄合同', { category:'工做', dueOn:'2026-12-23' });
    seed('旧合同', { category:'工做', status:'done' });
    await page.evaluate(() => loadMyTasks());
    await h.endsOn(chips, ['全部', '工厂', '工作', '家里', '工做']);

    // 「⋯」只在正在看的那个上，「全部」没有。键盘：Tab 到「⋯」，回车打开，回车改名。
    assert.equal(await more.count(), 0);
    await chip('家里').click();
    assert.equal(await more.count(), 1);
    assert.equal(await more.getAttribute('aria-label'), '分类「家里」的更多操作');
    await more.focus();
    await page.keyboard.press('Enter');
    assert.deepEqual((await menu.locator('[role="menuitem"]').allInnerTexts()).map(text => text.trim()), ['改名', '删除这个分类']);
    await page.keyboard.press('Escape');
    assert.equal(await focused(), 'my-task-category-more');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    assert.equal(await input.inputValue(), '家里');
    // 选字的回车不算；Esc 不改，按钮上的字也回来。
    const ime = await inputMethod(page);
    await ime.compose('jia');
    await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', keyCode:229, isComposing:true, bubbles:true, cancelable:true })));
    assert.deepEqual([await input.count(), writes.length], [1, 0], 'Enter inside a composition saves nothing');
    await ime.commit('家人');
    await page.keyboard.press('Escape');
    assert.deepEqual([await input.count(), await chips(), await focused(), writes.length], [0, ['全部', '工厂', '工作', '家里', '工做'], '家里', 0]);
    // 空的、没变的：收起，不存。
    for (const text of ['  ', '家里']) {
      await more.click();
      await pick('改名');
      await input.fill(text);
      await page.keyboard.press('Enter');
      assert.deepEqual([await input.count(), await focused(), writes.length], [0, '家里', 0]);
    }
    // 改名：位置不变，正在看的跟着换，清单还是那几条；没存成时字留着。
    await more.click();
    await pick('改名');
    state.broken = true;
    await input.fill('家里的事');
    await page.keyboard.press('Enter');
    await h.waitToast(page, '没存进去：磁盘忙');
    assert.equal(await input.inputValue(), '家里的事');
    state.broken = false;
    await page.keyboard.press('Enter');
    await h.endsOn(chips, ['全部', '工厂', '工作', '家里的事', '工做']);
    await h.waitToast(page, '「家里」改名为「家里的事」');
    assert.deepEqual([await active(), await focused(), await list(), categoryOf('整理相册')], ['家里的事', '家里的事', ['没定日期 · 1', '整理相册'], '家里的事']);
    // 抽屉里的分类也是新的。窗口要窄到清单右边放不下详情，才有抽屉。
    await page.setViewportSize({ width:1150, height:1000 });
    await page.waitForFunction(() => !myTaskDocked());
    await page.locator('#myTaskList [data-my-task-id]').click();
    await page.waitForFunction(() => document.getElementById('myTaskDrawer').classList.contains('open'));
    assert.deepEqual(await page.locator('#myTaskCategories [data-value]').allInnerTexts(), ['工厂', '工作', '家里的事', '工做']);
    assert.equal(await page.locator('#myTaskCategories [aria-pressed="true"]').innerText(), '家里的事');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('myTaskDrawer').classList.contains('open'));
    await page.setViewportSize({ width:1440, height:1000 });
    // 撤销：名字回来，还看着它。
    await undo();
    await h.endsOn(chips, ['全部', '工厂', '工作', '家里', '工做']);
    assert.deepEqual([await active(), categoryOf('整理相册')], ['家里', '家里']);
    await h.clearToasts(page);

    // 右键没在看的那个：看着的不变。点到别的分类也存，那一下点击照样算数。
    await chip('家里').click({ button:'right' });
    await pick('改名');
    await input.fill('家');
    await chip('工厂').click();
    await h.endsOn(chips, ['全部', '工厂', '工作', '家', '工做']);
    await h.endsOn(active, '工厂');
    // 改名时没改就点到别处：点到的那个照样选中。
    await chip('家').click({ button:'right' });
    await pick('改名');
    await chip('全部').click();
    assert.deepEqual([await input.count(), await active()], [0, '全部']);
    // 键盘的右键：Shift+F10。
    await chip('工厂').focus();
    await page.keyboard.press('Shift+F10');
    assert.equal(await menu.count(), 1);
    await page.keyboard.press('Escape');
    assert.equal(await focused(), '工厂');
    await h.clearToasts(page);

    // 改成已经有的：先问。不并就接着改；并了以后一起算，没有撤销。
    const before = writes.length;
    await chip('工做').click();
    await more.click();
    await pick('改名');
    await input.fill('工作');
    await page.keyboard.press('Enter');
    await confirmBox('取消', /把「工做」并进「工作」？[\s\S]*2 条任务/);
    assert.deepEqual([await input.inputValue(), writes.length], ['工作', before]);
    await h.endsOn(() => input.evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Enter');
    await confirmBox('并进去');
    await h.endsOn(chips, ['全部', '工厂', '工作', '家']);
    await h.waitToast(page, '「工做」并进了「工作」');
    assert.deepEqual([await active(), await focused(), await page.locator('#toast .toast-undo').count()], ['工作', '工作', 0]);
    assert.deepEqual([categoryOf('寄合同'), categoryOf('旧合同')], ['工作', '工作'], 'the done one too');
    await h.clearToasts(page);

    // 删除：先问，任务都留着，回到「全部」。取消什么都不变。
    await chip('家').click();
    await more.click();
    await pick('删除这个分类');
    await confirmBox('取消', /删除分类「家」？[\s\S]*1 条任务会留着，只是不再属于它/);
    assert.equal(categoryOf('整理相册'), '家');
    await more.click();
    await pick('删除这个分类');
    await confirmBox('删除这个分类');
    await h.endsOn(chips, ['全部', '工厂', '工作']);
    await h.waitToast(page, '已删除分类「家」');
    assert.deepEqual([await active(), await focused(), categoryOf('整理相册'), store.list().tasks.length], ['全部', '', '', 8]);

    // 别的窗口已经改掉了：说一声，读回最新的。
    await chip('工厂').click({ button:'right' });
    await pick('改名');
    store.renameCategory({ from:'工厂', to:'厂里' });
    await input.fill('车间');
    await page.keyboard.press('Enter');
    await h.waitToast(page, '没存进去：这个分类不存在');
    await h.endsOn(chips, ['全部', '厂里', '工作']);
    assert.equal(await input.count(), 0);
    await h.clearToasts(page);

    // 分组：默认按时间。组里先看日期，再看时间，全天的在后面；没定日期的最后。
    const group = name => page.locator('#myTaskGroupBy').getByRole('button', { name, exact:true });
    const pressed = () => page.locator('#myTaskGroupBy [aria-pressed="true"]').innerText();
    const byTime = ['已过期 · 1', '验货', '今天 · 1', '寄合同', '接下来 7 天 · 3', '回邮件', '报价单', '打样', '没定日期 · 2', '没分类的一条', '整理相册'];
    const open7 = async () => (await list()).filter(line => !line.startsWith('做完的'));
    assert.deepEqual([await pressed(), await open7()], ['按时间', byTime]);
    assert.equal(await page.locator('#myTaskList [data-my-task-action="postpone"]').count(), 1);
    await group('按优先级').click();
    assert.deepEqual([await pressed(), await open7()], ['按优先级',
      ['高优先级 · 3', '回邮件', '报价单', '打样', '低优先级 · 1', '验货', '没定优先级 · 3', '寄合同', '没分类的一条', '整理相册']]);
    // 逾期的还是红的；「都顺延到今天」只在按时间里。
    assert.equal(await page.locator('#myTaskList [data-my-task-id]', { hasText:'验货' }).locator('.my-task-late').innerText(), '逾期 1 天');
    assert.equal(await page.locator('#myTaskList [data-my-task-action="postpone"]').count(), 0);
    await group('按分类').focus();
    await page.keyboard.press('Enter');
    assert.deepEqual([await pressed(), await open7()], ['按分类',
      ['厂里 · 2', '验货', '打样', '工作 · 3', '寄合同', '回邮件', '报价单', '没分类 · 2', '没分类的一条', '整理相册']]);
    // 分类名里的符号照原样写。
    store.renameCategory({ from:'厂里', to:'<b>A&B' });
    await page.evaluate(() => loadMyTasks());
    await h.endsOn(async () => (await open7())[0], '<b>A&B · 2');
    assert.deepEqual(await chips(), ['全部', '<b>A&B', '工作']);
    store.renameCategory({ from:'<b>A&B', to:'厂里' });
    // 只在清单里有；下次打开还是按分类，也交给本机服务存一份。
    await page.locator('[data-my-task-view="board"]').click();
    assert.equal(await page.locator('#myTaskGroupBy').isVisible(), false);
    await page.locator('[data-my-task-view="list"]').click();
    await page.reload();
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded && myTaskState.loaded);
    assert.equal(await pressed(), '按分类');
    assert.equal(await page.evaluate(() => serverPrefKeys.has('ots-my-tasks-group-v1')), true);
    // 没有没做完的：没有要分的，不占地方。
    await page.locator('#myTaskSearch').fill('旧合同');
    assert.equal(await page.locator('#myTaskGroupBy').isVisible(), false);
    await page.locator('#myTaskSearch').fill('');

    // 两种主题、三种宽度：分类多、正在改一个长名字，页头和分组都不超出去。
    ['采购', '物流', '财务', '展会'].forEach(category => seed(`${category}的一条`, { category }));
    await page.evaluate(() => loadMyTasks());
    await h.endsOn(async () => (await chips()).length, 7);
    for (const [width, theme] of [[1440, 'light'], [1200, 'dark'], [390, 'light']]) {
      await page.setViewportSize({ width, height:900 });
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await chip('展会').click();
      await more.click();
      await pick('改名');
      await input.fill('明年春天的两个展会要准备的东西');
      const outside = await page.evaluate(() => [...document.querySelectorAll('#page-my-tasks .order-list-title-wrap > *, .my-task-category-input, #myTaskGroupBy, #myTaskGroupBy *, #myTaskList > *')]
        .filter(el => { const box = el.getBoundingClientRect(); return el.offsetParent && (box.left < -1 || box.right > innerWidth + 1); }).map(el => el.id || el.className));
      assert.deepEqual(outside, [], `${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}px does not scroll sideways`);
      await page.keyboard.press('Escape');
    }

    assert.deepEqual(errors, []);
    console.log('my-tasks category UI: ok');
  } finally {
    await close();
  }
})().catch(error => { console.error(error); process.exit(1); });
