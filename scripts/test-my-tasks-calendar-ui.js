#!/usr/bin/env node
// 任务页的日历：任务落在对的日子、格子里的先后、做完和逾期的样子、「还有 N 条」、翻月和「今天」、在一天里加一条、
// 拖到别的日子和撤销、「没定日期」拖上去、键盘、过了午夜重画、两种主题。只有自己的任务，没有订单和续费。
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
    const today = clock.now;
    const seed = (title, task = {}) => { clock.now = at('2026-12-10T09:00'); const saved = store.save({ task:{ title, ...task } }).task; clock.now = today; return saved; };
    const done = (title, task) => { store.move({ id:seed(title, task).id, status:'done', index:0 }); };
    // 同一天 6 条：有时间的按时间，全天的在后、优先级高的在前，做完的垫底。
    seed('普通的', { dueOn:'2026-12-25' });
    seed('要紧的', { dueOn:'2026-12-25', priority:3 });
    seed('下午开会', { dueOn:'2026-12-25', dueTime:'14:00', priority:1 });
    seed('早上寄样', { dueOn:'2026-12-25', dueTime:'09:30', category:'工作' });
    seed('中等的', { dueOn:'2026-12-25', priority:2 });
    done('做过的', { dueOn:'2026-12-25', dueTime:'08:00' });
    seed('昨天的', { dueOn:'2026-12-22' });
    seed('早上过了的', { dueOn:'2026-12-23', dueTime:'09:00' });
    seed('晚上的', { dueOn:'2026-12-23', dueTime:'20:00' });
    seed('下个月的', { dueOn:'2027-01-12' });
    seed('月初露出来的', { dueOn:'2027-01-02' });
    seed('学新课', { category:'学习' });
    seed('换打印机', { priority:2 });
    done('没日期做完的', {});
    await open({ view:'calendar' });

    const stored = title => store.list().tasks.find(task => task.title === title);
    const day = date => page.locator(`#myTaskMonthGrid [data-my-task-day="${date}"]`);
    const chips = date => day(date).locator('.my-task-chip').allTextContents();
    const more = date => day(date).locator('.my-task-day-more');
    const month = () => page.locator('#myTaskMonthTitle').innerText();
    const undated = () => page.locator('#myTaskUndatedList .my-task-chip').allTextContents();
    const step = name => page.locator(`[data-my-task-month="${name}"]`);
    const focusedDay = () => page.evaluate(() => document.activeElement.dataset.myTaskDay || '');
    const colour = (title, part = 'color') => page.locator('#myTaskCalendar .my-task-chip', { hasText:title }).evaluate((el, part) => getComputedStyle(el)[part], part);

    // 周一开头，整周：11 月 30 日到 1 月 3 日。今天有记号。
    assert.equal(await month(), '2026年12月');
    assert.deepEqual(await page.locator('#myTaskMonthGrid .calendar-weekday').allInnerTexts(), ['周一', '周二', '周三', '周四', '周五', '周六', '周日']);
    const dates = await page.locator('#myTaskMonthGrid [data-my-task-day]').evaluateAll(cells => cells.map(el => el.dataset.myTaskDay));
    assert.deepEqual([dates.length, dates[0], dates.at(-1)], [35, '2026-11-30', '2027-01-03']);
    assert.deepEqual(await page.locator('#myTaskMonthGrid .today').evaluateAll(cells => cells.map(el => el.dataset.myTaskDay)), ['2026-12-23']);
    assert.deepEqual(await chips('2027-01-02'), ['月初露出来的']);

    // 一天最多露 4 条，点「还有 2 条」全部展开，Esc 收起、焦点回到那个按钮。
    assert.deepEqual(await chips('2026-12-25'), ['09:30 早上寄样', '14:00 下午开会', '要紧的', '中等的']);
    assert.equal(await more('2026-12-25').innerText(), '还有 2 条');
    await more('2026-12-25').click();
    assert.deepEqual(await chips('2026-12-25'), ['09:30 早上寄样', '14:00 下午开会', '要紧的', '中等的', '普通的', '08:00 做过的']);
    assert.equal(await more('2026-12-25').innerText(), '收起');
    // 做完的划掉。
    assert.match(await colour('做过的', 'textDecorationLine'), /line-through/);
    await page.keyboard.press('Escape');
    assert.equal(await more('2026-12-25').innerText(), '还有 2 条');
    assert.equal(await page.evaluate(() => document.activeElement.className), 'my-task-day-more');
    // 过了日期的、今天过了时间的是红的，今天晚上的不是；左边的条按优先级分颜色。
    assert.equal(await colour('昨天的'), await colour('早上过了的'));
    assert.notEqual(await colour('昨天的'), await colour('晚上的'));
    assert.equal(new Set([await colour('要紧的', 'boxShadow'), await colour('中等的', 'boxShadow'), await colour('下午开会', 'boxShadow'), await colour('晚上的', 'boxShadow')]).size, 4);
    // 没定日期：只有没做完的，优先级高的在前。
    assert.deepEqual(await undated(), ['换打印机', '学新课']);
    assert.equal(await page.locator('#myTaskCalendar .my-task-chip', { hasText:'没日期做完的' }).count(), 0);

    // 按分类看，日历也跟着筛。
    await page.locator('#myTaskFilter button', { hasText:'工作' }).click();
    assert.deepEqual([await chips('2026-12-25'), await more('2026-12-25').count(), await page.locator('#myTaskUndated').isVisible()], [['09:30 早上寄样'], 0, false]);
    await page.locator('#myTaskFilter button', { hasText:'全部' }).click();

    // 翻月，「今天」回来；翻过去离开这一页，再进来又是这个月。
    await step(1).click();
    assert.equal(await month(), '2027年1月');
    assert.deepEqual(await chips('2027-01-12'), ['下个月的']);
    await step(1).click();
    assert.equal(await month(), '2027年2月');
    await step(0).click();
    assert.equal(await month(), '2026年12月');
    await step(-1).click();
    assert.equal(await month(), '2026年11月');
    await page.evaluate(() => setPage('dashboard'));
    await page.waitForFunction(() => location.hash === '#dashboard');
    await page.locator('.nav-item[data-page="my-tasks"]').click();
    await h.endsOn(month, '2026年12月');

    // 点一条是抽屉，Esc 关掉回到那一条。
    await page.locator('#myTaskCalendar .my-task-chip', { hasText:'晚上的' }).click();
    await page.waitForFunction(() => document.getElementById('myTaskDrawer').classList.contains('open'));
    assert.equal(await page.locator('#myTaskTitle').inputValue(), '晚上的');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('myTaskDrawer').classList.contains('open'));

    // 点一天的空白处：在那一天加一条，选字的回车不算，可以接着加；空着离开就收起。
    const input = day('2026-12-28').locator('.my-tasks-add');
    await day('2026-12-28').click();
    const ime = await inputMethod(page);
    await ime.compose('mai');
    await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', keyCode:229, isComposing:true, bubbles:true, cancelable:true })));
    assert.equal(writes.length, 0, 'Enter inside a composition saves nothing');
    await ime.commit('买打印纸');
    await page.keyboard.press('Enter');
    await h.endsOn(() => chips('2026-12-28'), ['买打印纸']);
    assert.equal(stored('买打印纸').dueOn, '2026-12-28');
    await page.keyboard.type('买墨');
    await page.keyboard.press('Enter');
    await h.endsOn(() => chips('2026-12-28'), ['买打印纸', '买墨']);
    await page.keyboard.press('Escape');
    assert.equal(await input.count(), 0);
    assert.equal(await focusedDay(), '2026-12-28');
    await day('2026-12-28').click({ position:{ x:60, y:10 } });
    assert.equal(await input.count(), 1);
    await page.locator('#myTaskSummary').click();
    assert.equal(await input.count(), 0);
    // 打了一半：重画、点到别处都还在；翻月就照样记下，不丢字。
    await day('2026-12-28').click({ position:{ x:60, y:10 } });
    await page.keyboard.type('打了一半');
    await page.evaluate(() => loadMyTasks());
    await page.locator('#myTaskSummary').click();
    assert.equal(await input.inputValue(), '打了一半');
    await step(1).click();
    await h.endsOn(() => stored('打了一半')?.dueOn, '2026-12-28');
    await step(-1).click();
    await h.endsOn(() => chips('2026-12-28'), ['买打印纸', '买墨', '打了一半']);
    // 没记成：字放回去。
    state.broken = true;
    await day('2026-12-29').click();
    await page.keyboard.type('买胶带');
    await page.keyboard.press('Enter');
    await h.waitToast(page, '没记下');
    assert.equal(await day('2026-12-29').locator('.my-tasks-add').inputValue(), '买胶带');
    state.broken = false;
    await page.keyboard.press('Escape');
    await h.clearToasts(page);

    // 键盘：方向键在日子之间走，走出这个月就翻月；回车在那一天加一条。
    await day('2026-12-31').focus();
    await page.keyboard.press('ArrowRight');
    assert.deepEqual([await month(), await focusedDay()], ['2027年1月', '2027-01-01']);
    await page.keyboard.press('ArrowUp');
    assert.deepEqual([await month(), await focusedDay()], ['2026年12月', '2026-12-25']);
    assert.equal(await page.locator('#myTaskMonthGrid [data-my-task-day][tabindex="0"]').count(), 1);
    await page.keyboard.press('Enter');
    assert.equal(await day('2026-12-25').locator('.my-tasks-add').count(), 1);
    await page.keyboard.press('Escape');

    // 拖到别的日子：那一格先亮，松手就改；撤销改回去，时间不变。放回原来那天什么都不存。
    const drag = async (title, date, lights = true) => {
      const from = await h.center(page, `#myTaskCalendar [data-my-task-id="${stored(title).id}"]`);
      const to = await day(date).boundingBox();
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x + 6, from.y + 6, { steps:2 });
      await page.waitForFunction(() => document.querySelector('#myTaskCalendar .dragging'));
      await page.mouse.move(to.x + to.width / 2, to.y + to.height - 12, { steps:10 });
      if (lights) await page.waitForFunction(date => document.querySelector(`[data-my-task-day="${date}"]`).classList.contains('drag-over'), date);
      else assert.equal(await page.locator('#myTaskCalendar .drag-over').count(), 0);
      await page.mouse.up();
      await page.waitForFunction(() => !document.querySelector('#myTaskCalendar :is(.dragging, .drag-over)'));
    };
    await drag('晚上的', '2026-12-30');
    await h.waitToast(page, '改到 12月30日');
    await h.endsOn(() => chips('2026-12-30'), ['20:00 晚上的']);
    await h.clickUndo(page, '改到 12月30日');
    await h.endsOn(() => chips('2026-12-23'), ['09:00 早上过了的', '20:00 晚上的']);
    assert.deepEqual([stored('晚上的').dueOn, stored('晚上的').dueTime], ['2026-12-23', '20:00']);
    await h.clearToasts(page);
    const before = writes.length;
    await drag('昨天的', '2026-12-22', false);
    assert.equal(writes.length, before, 'dropping a task on its own day saves nothing');
    // 没定日期的拖上去就有日期了；撤销又回到没定日期。
    await drag('学新课', '2026-12-24');
    await h.endsOn(() => chips('2026-12-24'), ['学新课']);
    assert.deepEqual(await undated(), ['换打印机']);
    await h.clickUndo(page, '改到 12月24日');
    await h.endsOn(undated, ['换打印机', '学新课']);
    assert.equal(stored('学新课').dueOn, '');
    await drag('学新课', '2026-12-24');
    await drag('换打印机', '2026-12-24');
    await h.endsOn(() => chips('2026-12-24'), ['换打印机', '学新课']);
    assert.equal(await page.locator('#myTaskUndated').isVisible(), false, 'nothing without a date: the list goes away');
    // 没存成：说一声，还在原处。
    await h.clearToasts(page);
    state.broken = true;
    await drag('学新课', '2026-12-29');
    await h.waitToast(page, '没存进去：磁盘忙');
    state.broken = false;
    assert.deepEqual(await chips('2026-12-24'), ['换打印机', '学新课']);

    // 过了午夜：不用动，今天的记号和红字自己变；到了新的一月，日历也跟着翻。
    clock.now = at('2026-12-24T00:01');
    await page.clock.setFixedTime(new Date(clock.now));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await h.endsOn(() => page.locator('#myTaskMonthGrid .today').getAttribute('data-my-task-day'), '2026-12-24');
    assert.equal(await colour('晚上的'), await colour('昨天的'));
    clock.now = at('2027-01-01T00:01');
    await page.clock.setFixedTime(new Date(clock.now));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await h.endsOn(month, '2027年1月');
    await step(-1).click();

    // 两种主题；最小的窗口和手机宽度不撑开页面。
    const light = await colour('做过的');
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await h.endsOn(async () => await colour('学新课') !== light, true);
    for (const width of [1200, 390]) {
      await page.setViewportSize({ width, height:720 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `the page fits at ${width}`);
    }
    assert.deepEqual(errors, []);
    console.log('my-tasks calendar UI: ok');
  } finally {
    await close();
  }
})().catch(error => { console.error(error); process.exit(1); });
