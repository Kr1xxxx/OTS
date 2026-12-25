#!/usr/bin/env node
// 任务页的清单、记一条、抽屉：侧栏的数、顶上记一条（输入法选字的回车不算、一句话识别和「×」）、清单分组和先后、逾期和过点、
// 优先级的圈、都顺延到今天、做完和撤销（会重复的长出下一次）、抽屉（时间、重复、优先级、小步骤、必填、没保存的提醒、
// 别处改过、删除和撤销、新分类）、搜、按分类看、过了午夜重画、读不出来、一条都没有。
// 看板和日历在 test-my-tasks-board-ui.js、test-my-tasks-calendar-ui.js；一句话识别的规则在 test-my-task-parse.js。
// 接口用真的存储模块（内存里的 SQLite）接住，页面看到的就是服务端会回的。
const assert = require('node:assert/strict');
const { h } = require('./helpers/board-page');
const { myTasksPage } = require('./helpers/my-tasks-page');
const { inputMethod } = require('./helpers/input-method');

const at = text => Date.parse(`${text}:00+08:00`);

(async () => {
  // 2026-12-23 是周三。
  const { page, store, clock, state, writes, errors, url, close } = await myTasksPage({ now:at('2026-12-23T10:30') });
  try {
    const today = clock.now;
    const seed = (title, task = {}, when = '2026-12-10T09:00') => { clock.now = at(when); return store.save({ task:{ title, ...task } }).task; };
    seed('回工厂的样品意见', { category:'工作', dueOn:'2026-12-22', status:'doing', priority:3, note:'第一行\n第二行' });
    seed('整理发票', { category:'工作', dueOn:'2026-12-23', status:'doing' });
    seed('备份照片', { category:'个人', dueOn:'2026-12-23', subtasks:[{ title:'导出相册', done:true }, { title:'拷到硬盘' }, { title:'检查一遍' }] });
    seed('预约体检', { category:'个人', dueOn:'2026-12-23', priority:2 });
    seed('开周会', { category:'工作', dueOn:'2026-12-23', dueTime:'14:00', repeat:'weekly' });
    seed('给客户回电话', { category:'工作', dueOn:'2026-12-23', dueTime:'09:30', priority:1 });
    seed('很久以前的事', { dueOn:'2026-12-13' });
    seed('订车票', { category:'个人', dueOn:'2026-12-30', dueTime:'09:00' });
    seed('看展会报名', { category:'工作', dueOn:'2026-12-31' });
    seed('续护照', { dueOn:'2027-02-03' });
    seed('学新课', { category:'学习' });
    seed('交水电费', { category:'个人', status:'done' }, '2026-12-17T09:00');
    seed('拍产品图', { category:'工作', status:'done' }, '2026-12-22T09:00');
    seed('换灯泡', { status:'done' }, '2026-12-16T23:00');
    seed('去年的账', { status:'done' }, '2025-12-30T09:00');
    clock.now = today;

    const stored = title => store.list().tasks.find(task => task.title === title);
    const column = status => store.list().tasks.filter(task => task.status === status).map(task => task.title);
    const nav = () => page.locator('[data-nav-count="my-tasks"]').innerText();
    const summary = () => page.locator('#myTaskSummary').innerText();
    // 清单从上到下：分组行只取分组的字，任务是「标题｜第二行」。
    const list = () => page.locator('#myTaskList').evaluate(el => [...el.children].filter(row => !row.matches('.ui-ghost')).map(row => row.matches('.task')
      ? `${row.querySelector('.task-title > span').textContent}｜${row.querySelector('.task-sub').textContent}` : (row.querySelector('span') || row).textContent.trim()));
    const titles = async () => (await list()).filter(line => line.includes('｜')).map(line => line.split('｜')[0]);
    const row = title => page.locator('#myTaskList [data-my-task-id]', { hasText:title });
    const open = async target => {
      await target.click();
      await page.waitForFunction(() => document.getElementById('myTaskDrawer').classList.contains('open'));
      await h.settle(page, '#myTaskDrawer .subs-drawer');
    };
    const closed = () => page.waitForFunction(() => !document.getElementById('myTaskDrawer').classList.contains('open'));
    const discard = async () => {
      await page.waitForFunction(() => document.getElementById('confirmModal').classList.contains('open'));
      await h.settle(page, '#confirmModal');
      await page.locator('#confirmModal button', { hasText:'放弃修改' }).click();
      await closed();
    };
    const setClock = async when => {
      clock.now = at(when);
      await page.clock.setFixedTime(new Date(clock.now));
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    };

    // 入口：开在工作台，侧栏的数已经有了（今天和以前到期、没做完的，7 条）；点进去标题是「任务」。
    await page.clock.setFixedTime(new Date(clock.now));
    await page.goto(`${url}#dashboard`);
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    await h.endsOn(nav, '7', 'the nav count is there before the page is opened');
    assert.deepEqual(await page.locator('.sidebar .nav-item').evaluateAll(items => items.slice(0, 3).map(el => el.dataset.page)), ['dashboard', 'my-tasks', 'calendar']);
    await page.locator('.nav-item[data-page="my-tasks"]').click();
    await row('学新课').waitFor();
    assert.equal(new URL(page.url()).hash, '#my-tasks');
    assert.equal(await page.locator('.page-title').innerText(), '任务');
    assert.equal(await summary(), '今天 7 条 · 逾期 2 条');

    // 分组、组里的先后（日期、时间、优先级、看板上的先后）、日期的写法。12 月 30 日是今天加 7 天，还在「接下来 7 天」里。
    assert.deepEqual(await list(), [
      '已过期 · 2', '很久以前的事｜逾期 10 天', '回工厂的样品意见｜工作 · 逾期 1 天',
      '今天 · 5', '给客户回电话｜工作 · 今天 09:30 已过', '开周会｜工作 · 今天 14:00', '预约体检｜个人 · 今天', '备份照片｜个人 · 今天 · 小步骤 1/3', '整理发票｜工作 · 今天',
      '接下来 7 天 · 1', '订车票｜个人 · 12月30日 周三 09:00',
      '以后 · 2', '看展会报名｜工作 · 12月31日', '续护照｜2027年2月3日',
      '没定日期 · 1', '学新课｜学习',
      '做完的 · 最近 7 天 2 条'
    ]);
    // 会重复的有图标，说得出是哪种。
    assert.deepEqual(await page.locator('#myTaskList .my-task-repeat').evaluateAll(els => els.map(el => [el.closest('.task').querySelector('.task-title').textContent, el.title])), [['开周会', '每周重复']]);
    // 圈的颜色：高红、中黄、低强调色、没有灰，四种都不一样，两种主题都是。
    const rings = () => page.evaluate(() => ['回工厂的样品意见', '预约体检', '给客户回电话', '整理发票'].map(title => getComputedStyle([...document.querySelectorAll('#myTaskList [data-my-task-id]')].find(el => el.textContent.includes(title)).querySelector('.my-task-check')).borderColor));
    const light = await rings();
    assert.equal(new Set(light).size, 4);
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    assert.equal(new Set(await rings()).size, 4);
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    // 字是红的只有逾期和过了点的。
    const reds = await page.locator('.my-tasks-left').evaluate(el => {
      const red = getComputedStyle(el.querySelector('.my-task-late')).color;
      return [...el.querySelectorAll('*')].filter(node => node.offsetParent && node.textContent.trim() && getComputedStyle(node).color === red).map(node => node.textContent);
    });
    assert.deepEqual(reds, ['逾期 10 天', '逾期 1 天', '今天 09:30 已过']);

    // 做完的：展开是最近 7 天的（今天算一天，17 日在里面、16 日不在），再点才有更早的。
    await page.locator('[data-my-task-action="done"]').click();
    assert.deepEqual((await list()).slice(-4), ['做完的 · 最近 7 天 2 条', '拍产品图｜工作 · 12月22日', '交水电费｜个人 · 12月17日', '更早的 2 条 · 全部显示']);
    await page.locator('#myTaskList [data-my-task-action="older"]').click();
    assert.deepEqual((await list()).slice(-2), ['换灯泡｜12月16日', '去年的账｜2025年12月30日']);
    // 点实心圈：放回待开始。
    await row('换灯泡').locator('.my-task-check').click();
    await h.endsOn(() => stored('换灯泡').status, 'todo');
    await h.endsOn(async () => (await list()).filter(line => line.startsWith('没定日期')), ['没定日期 · 2']);
    await page.locator('[data-my-task-action="done"]').click();

    // 顶上记一条：选字的回车不记，再按回车才记；记完框空了、光标还在，可以接着记。
    const add = page.locator('#myTaskAdd');
    await add.click();
    const ime = await inputMethod(page);
    await ime.compose('mai bi');
    await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', keyCode:229, isComposing:true, bubbles:true, cancelable:true })));
    assert.equal(writes.filter(write => write.action === 'save').length, 0, 'Enter inside a composition saves nothing');
    await ime.commit('买笔');
    assert.equal(await add.inputValue(), '买笔');
    await page.keyboard.press('Enter');
    await row('买笔').waitFor();
    assert.equal(await add.inputValue(), '');
    await page.keyboard.type('买纸');
    await page.keyboard.press('Enter');
    await row('买纸').waitFor();
    await page.keyboard.press('Enter');
    assert.deepEqual([stored('买笔').status, stored('买笔').dueOn, stored('买笔').category], ['todo', '', '']);
    assert.deepEqual(writes.filter(write => write.action === 'save').map(write => write.task.title), ['买笔', '买纸'], 'an empty line saves nothing');
    // 没记成：字放回去，再按一次回车就记下。
    state.broken = true;
    await page.keyboard.type('买墨');
    await page.keyboard.press('Enter');
    await h.waitToast(page, '没记下');
    assert.equal(await add.inputValue(), '买墨');
    state.broken = false;
    await page.keyboard.press('Enter');
    await row('买墨').waitFor();
    await h.clearToasts(page);

    // 做完一条：侧栏少一条；撤销回到原来那一列、原来的位置。
    assert.deepEqual(column('doing'), ['回工厂的样品意见', '整理发票']);
    await row('回工厂的样品意见').locator('.my-task-check').click();
    await h.waitToast(page, '做完了：回工厂的样品意见');
    await h.endsOn(nav, '6');
    assert.equal(await summary(), '今天 6 条 · 逾期 1 条');
    assert.equal(stored('回工厂的样品意见').status, 'done');
    await h.clickUndo(page, '做完了：回工厂的样品意见');
    await h.endsOn(nav, '7');
    assert.deepEqual(column('doing'), ['回工厂的样品意见', '整理发票']);
    await h.clearToasts(page);

    // 会重复的：做完写下一次是哪天，下一次马上在清单里；撤销把下一次收回，还是每周重复。
    await row('开周会').locator('.my-task-check').click();
    await h.waitToast(page, '做完了：开周会 · 下一次 12月30日');
    await h.endsOn(async () => (await list()).filter(line => line.startsWith('开周会')), ['开周会｜工作 · 12月30日 周三 14:00']);
    await h.clickUndo(page, '做完了：开周会');
    await h.endsOn(async () => (await list()).filter(line => line.startsWith('开周会')), ['开周会｜工作 · 今天 14:00']);
    assert.deepEqual(store.list().tasks.filter(task => task.title === '开周会').map(task => [task.repeat, task.status, task.dueOn]), [['weekly', 'todo', '2026-12-23']]);
    await h.clearToasts(page);

    // 都顺延到今天：过期的一次改到今天，撤销各回各的日期。没存进去要说。
    const postpone = page.locator('#myTaskList [data-my-task-action="postpone"]');
    state.broken = true;
    await postpone.click();
    await h.waitToast(page, '没存进去：磁盘忙');
    state.broken = false;
    await h.clearToasts(page);
    await postpone.click();
    await h.waitToast(page, '2 条顺延到今天');
    await h.endsOn(summary, '今天 7 条');
    assert.equal(await postpone.count(), 0);
    assert.deepEqual([stored('很久以前的事').dueOn, stored('回工厂的样品意见').dueOn], ['2026-12-23', '2026-12-23']);
    await h.clickUndo(page, '2 条顺延到今天');
    await h.endsOn(summary, '今天 7 条 · 逾期 2 条');
    assert.deepEqual([stored('很久以前的事').dueOn, stored('回工厂的样品意见').dueOn], ['2026-12-13', '2026-12-22']);
    await h.clearToasts(page);

    // 一句话识别：打字的时候下面写着认出了什么；点「×」那一样留在标题里，光标还在框里；回车存的就是写着的。
    const chips = () => page.locator('.my-task-found .oc-pill').allInnerTexts();
    await add.click();
    await page.keyboard.type('明天下午3点 交报告 !高 #工作');
    assert.deepEqual(await chips(), ['12月24日 周四', '15:00', '优先级 高', '分类 工作']);
    await page.locator('.my-task-found button').nth(1).click();
    assert.deepEqual(await chips(), ['12月24日 周四', '优先级 高', '分类 工作']);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'myTaskAdd');
    // 键盘也能到「×」：按完光标回到框里。
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.text), '明天');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    assert.deepEqual(await chips(), ['12月24日 周四', '分类 工作']);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'myTaskAdd');
    // 没记成：字和点过的「×」都还在。
    state.broken = true;
    await page.keyboard.press('Enter');
    await h.waitToast(page, '没记下');
    await h.endsOn(chips, ['12月24日 周四', '分类 工作']);
    state.broken = false;
    await page.keyboard.press('Enter');
    await row('下午3点 交报告 !高').waitFor();
    assert.equal(await page.locator('.my-task-found').count(), 0);
    let quick = stored('下午3点 交报告 !高');
    assert.deepEqual([quick.dueOn, quick.dueTime, quick.priority, quick.category], ['2026-12-24', '', 0, '工作']);
    // 框空了就重新开始：上一条点过的「×」不管下一条。离开输入框，字还在，那一行也还在（收起来的话，下面正要点的那一条会挪开）。
    await page.keyboard.type('每周五下午3点 写周报');
    assert.deepEqual(await chips(), ['15:00', '每周 · 12月25日 周五起']);
    // 从这里起看的是弹出的抽屉：窗口窄到清单右边放不下详情（放得下的在 test-my-tasks-split-ui.js）。
    await page.setViewportSize({ width:1150, height:1000 });
    await page.waitForFunction(() => !myTaskDocked());
    await open(row('备份照片').locator('.task-main'));
    await page.keyboard.press('Escape');
    await closed();
    assert.equal((await chips()).length, 2);
    await add.focus();
    await page.keyboard.press('Enter');
    await row('写周报').waitFor();
    quick = stored('写周报');
    assert.deepEqual([quick.dueOn, quick.dueTime, quick.repeat], ['2026-12-25', '15:00', 'weekly']);
    ['下午3点 交报告 !高', '写周报'].forEach(title => store.remove({ id:stored(title).id, baseUpdatedAt:stored(title).updatedAt }));
    await page.evaluate(() => loadMyTasks());
    await row('写周报').waitFor({ state:'detached' });
    await h.clearToasts(page);

    // 抽屉：键盘打开，内容都在；改了没存，关之前先问，退出软件前也算没保存。
    await row('回工厂的样品意见').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('myTaskDrawer').classList.contains('open'));
    await h.settle(page, '#myTaskDrawer .subs-drawer');
    const title = page.locator('#myTaskTitle');
    const drawer = page.locator('#myTaskDrawer');
    assert.deepEqual(await page.evaluate(() => {
      const form = document.getElementById('myTaskForm').elements;
      return [form.myTaskTitle.value, form.myTaskNote.value, form.myTaskDue.value, document.querySelector('#myTaskPriority [aria-pressed="true"]').textContent, document.getElementById('myTaskLate').textContent, otsUnsavedForms()];
    }), ['回工厂的样品意见', '第一行\n第二行', '2026-12-22', '高', '逾期 1 天', []]);
    await title.fill('回工厂');
    assert.deepEqual(await page.evaluate(() => otsUnsavedForms()), ['任务 回工厂的样品意见']);
    await drawer.locator('[data-my-task-close]').click();
    await page.waitForFunction(() => document.getElementById('confirmModal').classList.contains('open'));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('confirmModal').classList.contains('open'));
    assert.equal(await title.inputValue(), '回工厂', 'Escape in the question keeps editing');
    // 标题必填。
    await title.fill('  ');
    await page.locator('#myTaskSave').click();
    assert.equal(await page.locator('#myTaskError').innerText(), '请写标题');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'myTaskTitle');
    // 改标题、日期、优先级、做到哪了，新加一个分类，一起保存。
    await title.fill('回工厂');
    await page.locator('#myTaskDue').fill('2026-12-25');
    await page.waitForFunction(() => document.getElementById('myTaskLate').hidden);
    await drawer.locator('[data-my-task-category-add]').click();
    await page.locator('#myTaskCategoryNew').fill('工厂');
    await page.keyboard.press('Enter');
    assert.equal(await drawer.locator('#myTaskCategories [aria-pressed="true"]').innerText(), '工厂');
    assert.deepEqual(await drawer.locator('#myTaskStatus button').allInnerTexts(), ['待开始', '进行中', '已完成']);
    await drawer.locator('#myTaskStatus [data-value="todo"]').click();
    await drawer.locator('#myTaskPriority [data-value="2"]').click();
    await page.locator('#myTaskSave').click();
    await closed();
    const saved = stored('回工厂');
    assert.deepEqual([saved.dueOn, saved.category, saved.status, saved.priority, saved.note], ['2026-12-25', '工厂', 'todo', 2, '第一行\n第二行']);
    await h.endsOn(async () => (await list()).slice(8, 10), ['接下来 7 天 · 2', '回工厂｜工厂 · 12月25日 周五']);

    // 别的窗口改过：不盖掉，说清楚；关掉重开是最新的。
    await open(row('整理发票').locator('.task-main'));
    const other = stored('整理发票');
    store.save({ task:{ ...other, title:'整理全年发票' }, baseUpdatedAt:other.updatedAt });
    await title.fill('整理一下');
    await page.locator('#myTaskSave').click();
    await h.endsOn(() => page.locator('#myTaskError').innerText(), /别处改过/);
    assert.ok(stored('整理全年发票'));
    await page.keyboard.press('Escape');
    await discard();
    await row('整理全年发票').waitFor();

    // 「⋯」里的删除：马上删，提示里能撤销，连位置和写下的时间一起回来。
    const gone = stored('整理全年发票');
    await open(row('整理全年发票').locator('.task-main'));
    await page.locator('#myTaskMore').click();
    await h.settle(page, '.board-menu');
    await page.locator('.board-menu [role="menuitem"]', { hasText:'删除' }).click();
    await closed();
    await h.waitToast(page, '已删除：整理全年发票');
    assert.equal(stored('整理全年发票'), undefined);
    await h.clickUndo(page, '已删除：整理全年发票');
    await row('整理全年发票').waitFor();
    assert.deepEqual([stored('整理全年发票').position, stored('整理全年发票').createdAt], [gone.position, gone.createdAt]);
    await h.clearToasts(page);

    // 时间和重复：没有日期不能填时间；选了重复就从今天开始；时间随手写也认，写错了不让存；日期清掉，两样跟着清。
    const field = name => page.locator(`#myTask${name}`);
    const repeatShown = () => drawer.locator('#myTaskRepeat [aria-pressed="true"]').innerText();
    await open(row('学新课').locator('.task-main'));
    assert.equal(await field('Time').isDisabled(), true);
    await drawer.locator('#myTaskRepeat button', { hasText:'每天' }).click();
    assert.equal(await field('Due').inputValue(), '2026-12-23');
    await field('Time').fill('下午四点半');
    await field('Time').blur();
    assert.equal(await field('Time').inputValue(), '16:30');
    await field('Time').fill('9');
    await field('Time').blur();
    assert.equal(await field('Late').innerText(), '今天 09:00 已过');
    await field('Time').fill('二十六点');
    await page.locator('#myTaskSave').click();
    assert.equal(await page.locator('#myTaskError').innerText(), '时间不对，写成 14:30 这样');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'myTaskTime');
    await field('Time').fill('1630');
    await page.keyboard.press('Enter');
    await closed();
    assert.deepEqual([stored('学新课').dueOn, stored('学新课').dueTime, stored('学新课').repeat], ['2026-12-23', '16:30', 'daily']);
    await h.endsOn(async () => (await list()).filter(line => line.startsWith('学新课')), ['学新课｜学习 · 今天 16:30']);
    // 在抽屉里做完：和点圈一样，有下一次，也能撤销。
    await open(row('学新课').locator('.task-main'));
    assert.deepEqual([await field('Time').inputValue(), await repeatShown()], ['16:30', '每天']);
    await drawer.locator('#myTaskStatus [data-value="done"]').click();
    await page.locator('#myTaskSave').click();
    await closed();
    await h.waitToast(page, '做完了：学新课 · 下一次 12月24日');
    await h.clickUndo(page, '做完了：学新课');
    await h.endsOn(() => store.list().tasks.filter(task => task.title === '学新课').map(task => [task.status, task.dueOn, task.repeat]), [['todo', '2026-12-23', 'daily']]);
    await open(row('学新课').locator('.task-main'));
    await field('Due').fill('');
    await field('Due').blur();
    assert.deepEqual([await field('Time').inputValue(), await field('Time').isDisabled(), await repeatShown()], ['', true, '不重复']);
    await page.locator('#myTaskSave').click();
    await closed();
    assert.deepEqual([stored('学新课').dueOn, stored('学新课').dueTime, stored('学新课').repeat], ['', '', '']);
    await h.clearToasts(page);

    // 小步骤：回车加一步、光标留着；选字的回车不算；勾、改、空的按退格删掉回到上一步；也算没保存的修改；没按回车的那一步也存。
    const steps = () => drawer.locator('#myTaskSteps input').evaluateAll(els => els.map(el => el.value));
    const step = page.locator('#myTaskStepNew');
    await open(row('备份照片').locator('.task-main'));
    assert.deepEqual(await steps(), ['导出相册', '拷到硬盘', '检查一遍']);
    assert.deepEqual(await page.evaluate(() => otsUnsavedForms()), []);
    await step.click();
    await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', keyCode:229, bubbles:true, cancelable:true })));
    await page.keyboard.type('删掉旧的');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    assert.deepEqual([await steps(), await step.inputValue(), await page.evaluate(() => document.activeElement.id)], [['导出相册', '拷到硬盘', '检查一遍', '删掉旧的'], '', 'myTaskStepNew']);
    assert.deepEqual(await page.evaluate(() => otsUnsavedForms()), ['任务 备份照片']);
    await drawer.locator('#myTaskSteps .my-task-check').nth(1).click();
    const third = drawer.locator('#myTaskSteps input').nth(2);
    await third.fill('');
    await third.press('Backspace');
    assert.deepEqual([await steps(), await page.evaluate(() => document.activeElement.value)], [['导出相册', '拷到硬盘', '删掉旧的'], '拷到硬盘']);
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement.value), '删掉旧的');
    await drawer.locator('[data-my-task-step-delete]').nth(2).click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'myTaskStepNew');
    await page.keyboard.type('写个标签');
    await page.locator('#myTaskSave').click();
    await closed();
    assert.deepEqual(stored('备份照片').subtasks.map(({ title, done }) => [title, done]), [['导出相册', true], ['拷到硬盘', true], ['写个标签', false]]);
    await h.endsOn(async () => (await list()).filter(line => line.startsWith('备份照片')), ['备份照片｜个人 · 今天 · 小步骤 2/3']);
    await open(row('备份照片').locator('.task-main'));
    await step.fill('不要了');
    await page.keyboard.press('Escape');
    await discard();
    // 最多 50 步：满了就没有「加一步」。
    const full = stored('学新课');
    store.save({ task:{ ...full, subtasks:Array.from({ length:49 }, (_, index) => ({ title:`第${index + 1}课` })) }, baseUpdatedAt:full.updatedAt });
    await page.evaluate(() => loadMyTasks());
    await h.endsOn(async () => (await list()).filter(line => line.startsWith('学新课')), ['学新课｜学习 · 小步骤 0/49']);
    await open(row('学新课').locator('.task-main'));
    await step.fill('第50课');
    await step.press('Enter');
    assert.equal(await step.isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement.value), '第50课');
    await page.locator('#myTaskSave').click();
    await closed();
    assert.equal(stored('学新课').subtasks.length, 50);
    await h.clearToasts(page);

    // 搜：标题、备注、小步骤都搜，做完的直接列出来；Esc 清掉；离开这一页再回来也清掉。
    const search = page.locator('#myTaskSearch');
    await search.fill('第二行');
    assert.deepEqual([await titles(), await summary()], [['回工厂'], '找到 1 条']);
    await search.fill('硬盘');
    assert.deepEqual(await titles(), ['备份照片']);
    // 输入法还在选字：先不搜，选好了才搜。
    await search.fill('');
    await ime.compose('gong');
    assert.ok((await titles()).length > 1);
    await ime.commit('工厂');
    await h.endsOn(titles, ['回工厂']);
    await search.fill('账');
    assert.deepEqual(await list(), ['做完的 · 1', '去年的账｜2025年12月30日']);
    await search.fill('没有这个');
    assert.deepEqual([await list(), await summary()], [['没有符合的任务'], '没有符合的任务']);
    // 搜着的时候记一条，眼前看不到：说一声，能打开。
    await add.fill('新记的一条');
    await add.press('Enter');
    await h.waitToast(page, '记下了：新记的一条');
    await page.locator('#toast .toast-undo', { hasText:'打开' }).click();
    await page.waitForFunction(() => document.getElementById('myTaskDrawer').classList.contains('open'));
    await h.settle(page, '#myTaskDrawer .subs-drawer');
    assert.equal(await title.inputValue(), '新记的一条');
    await page.keyboard.press('Escape');
    await closed();
    await search.press('Escape');
    assert.equal(await search.inputValue(), '');
    await row('新记的一条').waitFor();
    await search.fill('硬盘');
    await page.evaluate(() => { setPage('dashboard'); setPage('my-tasks'); });
    assert.equal(await search.inputValue(), '');
    await row('新记的一条').waitFor();
    store.remove({ id:stored('新记的一条').id, baseUpdatedAt:stored('新记的一条').updatedAt });
    await page.evaluate(() => loadMyTasks());
    await row('新记的一条').waitFor({ state:'detached' });
    await h.clearToasts(page);

    // 抽屉看完了，回到原来的宽度。
    await page.setViewportSize({ width:1440, height:1000 });

    // 按分类看：先用过的在前。看着某个分类时记的就是那个分类，两种看法都跟着筛。
    const filters = page.locator('#myTaskFilter [data-my-task-filter]');
    assert.deepEqual(await filters.allInnerTexts(), ['全部', '工厂', '工作', '个人', '学习']);
    await filters.filter({ hasText:'个人' }).click();
    assert.equal(await summary(), '今天 2 条');
    assert.deepEqual(await titles(), ['预约体检', '备份照片', '订车票']);
    await add.fill('洗车');
    await add.press('Enter');
    await row('洗车').waitFor();
    assert.equal(stored('洗车').category, '个人');
    assert.equal(await nav(), '6', 'the nav count is about every category');

    await filters.filter({ hasText:'全部' }).click();

    // 换一种看法：清单收起来，下次打开还是那一种；数据都在。
    const view = name => page.locator(`[data-my-task-view="${name}"]`);
    await view('board').click();
    assert.equal(await page.locator('#myTaskList').isVisible(), false);
    assert.equal(await page.evaluate(() => localStorage.getItem('ots-my-tasks-view-v1')), 'board');
    await page.reload();
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded && myTaskState.loaded);
    assert.ok(await view('board').evaluate(el => el.classList.contains('active')));
    await view('list').click();
    const unfinished = store.list().tasks.filter(task => task.status !== 'done').map(task => task.title);
    assert.deepEqual((await titles()).sort(), unfinished.sort());

    // 定的时间过了就变红；过了午夜，数和日期自己变。
    assert.equal(await summary(), '今天 6 条 · 逾期 1 条');
    await setClock('2026-12-23T14:01');
    await page.evaluate(() => renderMyTasks());
    assert.ok((await list()).includes('开周会｜工作 · 今天 14:00 已过'));
    await setClock('2026-12-24T00:01');
    await h.endsOn(summary, '今天 6 条 · 逾期 6 条');
    assert.ok((await list()).includes('整理全年发票｜工作 · 逾期 1 天'));
    await setClock('2026-12-25T00:01');
    await h.endsOn(nav, '7', 'the nav count follows the day');

    // 最小的窗口、手机那么窄，分类多、正在打字：页头、清单、认出来的几样都不超出去；抽屉也是。
    ['采购', '物流', '财务', '展会', '独立站', '家里人的事'].forEach(category => store.save({ task:{ title:`${category}的一条`, category } }));
    await page.evaluate(() => loadMyTasks());
    await row('采购的一条').waitFor();
    // 1200 是软件最小的窗口，详情在清单右边；390 是抽屉。
    for (const width of [1200, 390]) {
      const docked = width === 1200;
      await page.setViewportSize({ width, height:720 });
      await page.waitForFunction(docked => myTaskDocked() === docked, docked);
      await add.fill('明天下午3点 交报告 !高 #工作');
      if (docked) await row('备份照片').click();
      else await open(row('备份照片').locator('.task-main'));
      const outside = await page.evaluate(() => [...document.querySelectorAll('.order-list-title-wrap > *, .my-task-found, .my-task-found > *, #myTaskList > *, #myTaskForm *')]
        .filter(el => el.offsetParent && el.closest('#page-my-tasks, #myTaskForm') && !el.closest('#myTaskFilter > *'))
        .filter(el => { const box = el.getBoundingClientRect(); return box.left < -1 || box.right > innerWidth + 1; }).map(el => el.id || el.className));
      assert.deepEqual(outside, [], `${width}px`);
      if (!docked) {
        await page.keyboard.press('Escape');
        await closed();
      }
      await add.fill('');
    }
    await page.setViewportSize({ width:1440, height:1000 });

    // 读不出来：说一声，已经有的还在。
    state.broken = true;
    await page.evaluate(() => { setPage('dashboard'); setPage('my-tasks'); });
    await h.endsOn(() => page.locator('#myTaskPageError').innerText(), /任务没读出来：磁盘忙/);
    assert.ok((await titles()).length);
    state.broken = false;
    await page.evaluate(() => { setPage('dashboard'); setPage('my-tasks'); });
    await page.waitForFunction(() => document.getElementById('myTaskPageError').hidden);

    // 一条都没有：一句话，顶上不写数，侧栏也不写。
    store.list().tasks.forEach(task => store.remove({ id:task.id, baseUpdatedAt:task.updatedAt }));
    await page.evaluate(() => { setPage('dashboard'); setPage('my-tasks'); });
    await h.endsOn(list, ['还没有任务。在上面打一行字，回车就记下。']);
    assert.equal(await summary(), '');
    assert.equal(await page.locator('[data-nav-count="my-tasks"]').textContent(), '');
    assert.deepEqual(errors, []);
    console.log('my-tasks UI: ok');
  } finally {
    await close();
  }
})().catch(error => { console.error(error); process.exit(1); });
