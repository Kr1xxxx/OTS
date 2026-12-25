#!/usr/bin/env node
// 工作台的「任务」：今天的和已过期的列在这里，和任务页、侧栏是同一批；能勾、能撤销、能记、能顺延；空着时的字；
// 每天的问候把任务也数上。
const assert = require('node:assert/strict');
const { h } = require('./helpers/board-page');
const { myTasksPage } = require('./helpers/my-tasks-page');

(async () => {
  // 2026-12-23 周三 10:00。
  const lab = await myTasksPage({ now:new Date('2026-12-23T10:00:00+08:00').getTime() });
  const { page, store, state, writes, errors } = lab;
  try {
    const save = task => store.save({ task }).task;
    save({ title:'开周会', dueOn:'2026-12-23', dueTime:'14:00', category:'工作' });
    save({ title:'交电费', dueOn:'2026-12-22', category:'家里' });
    save({ title:'买明年的台历', dueOn:'2026-12-28' });
    save({ title:'想换个显示器' });
    await lab.open();
    await h.waitToast(page, '早上好，今天有 1 条任务');
    assert.match(await page.locator('#toast .toast-item', { hasText:'早上好' }).innerText(), /任务另有 1 条已过期/);
    await h.clearToasts(page);
    await page.evaluate(() => setPage('dashboard'));

    const block = page.locator('#dashMyTasks');
    const add = page.locator('#dashMyTaskAdd');
    const meta = () => page.locator('#dashMyTaskMeta').innerText();
    const titles = () => page.locator('#dashMyTaskList .task-title > span:first-child').allInnerTexts();
    const nav = () => page.locator('[data-nav-count="my-tasks"]').innerText();
    const stored = title => store.list().tasks.find(task => task.title === title);
    const row = title => page.locator('#dashMyTaskList [data-my-task-id]', { hasText:title });

    // 过期的在前，今天的在后；以后的和没定日期的不列。
    assert.deepEqual(await titles(), ['交电费', '开周会']);
    assert.equal(await meta(), '今天 1 条 · 已过期 1 条');
    assert.match(await row('开周会').innerText(), /14:00/);

    // 勾掉一条：这里、侧栏都少一条；撤销回来。
    await row('开周会').locator('.my-task-check').click();
    await h.waitToast(page, '做完了：开周会');
    await h.endsOn(titles, ['交电费']);
    assert.equal(stored('开周会').status, 'done');
    assert.equal(await meta(), '已过期 1 条');
    await h.endsOn(nav, '1');
    await h.clickUndo(page, '做完了：开周会');
    await h.endsOn(titles, ['交电费', '开周会']);
    await h.clearToasts(page);

    // 记一条：认日期和时间，光标留在框里接着记；没写日期的记下了但不列在这里。
    await add.click();
    await page.keyboard.type('今天下午4点 回邮件 !高');
    assert.deepEqual(await block.locator('.my-task-found .oc-pill').allInnerTexts(), ['今天', '16:00', '优先级 高']);
    await page.keyboard.press('Enter');
    await h.endsOn(titles, ['交电费', '开周会', '回邮件']);
    assert.deepEqual([stored('回邮件').dueOn, stored('回邮件').dueTime, stored('回邮件').priority], ['2026-12-23', '16:00', 3]);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'dashMyTaskAdd');
    assert.equal(await add.inputValue(), '');
    // 在这里记的不带任务页上正筛着的分类。
    await page.evaluate(() => { setPage('my-tasks'); });
    await page.locator('#myTaskFilter [data-my-task-filter]', { hasText:'家里' }).click();
    await page.evaluate(() => setPage('dashboard'));
    await add.click();
    await page.keyboard.type('今天 寄样品');
    await page.keyboard.press('Enter');
    await row('寄样品').waitFor();
    assert.equal(stored('寄样品').category, '');
    // 没记成：字放回去。
    state.broken = true;
    await page.keyboard.type('今天 买墨');
    await page.keyboard.press('Enter');
    await h.waitToast(page, '没记下');
    assert.equal(await add.inputValue(), '今天 买墨');
    state.broken = false;
    await add.fill('');
    await h.clearToasts(page);

    // 都顺延到今天：只动过期的，不管任务页筛着哪一类。
    await page.locator('#dashMyTaskList [data-my-task-action="postpone"]').click();
    await h.waitToast(page, '顺延到今天');
    await h.endsOn(meta, '今天 4 条');
    assert.equal(stored('交电费').dueOn, '2026-12-23');
    await h.clearToasts(page);

    // 点一条：去任务页，打开那一条。
    await row('开周会').locator('.task-main').click();
    await page.waitForFunction(() => document.getElementById('page-my-tasks').classList.contains('active'));
    await page.waitForFunction(id => myTaskDraft?.id === id, stored('开周会').id);

    // 全做完：侧栏没有数，这里写着能怎么用。
    await page.evaluate(() => setPage('dashboard'));
    for (const title of ['交电费', '开周会', '回邮件', '寄样品']) {
      await row(title).locator('.my-task-check').click();
      await h.endsOn(async () => (await titles()).includes(title), false);
    }
    assert.equal(await meta(), '今天没有任务');
    assert.match(await page.locator('#dashMyTaskList').innerText(), /回车就记下/);
    assert.equal(await page.locator('#dashMyTaskList .task').count(), 0);
    assert.ok(writes.every(write => write.action !== 'delete'));
    assert.deepEqual(errors, []);
    console.log('Dashboard tasks UI test passed.');
  } finally {
    await lab.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
