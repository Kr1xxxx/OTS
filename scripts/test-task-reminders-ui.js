#!/usr/bin/env node
// 到点提醒交给 macOS 的那一半（壳用假的 taskReminders 接住）和铃铛里那一条：
// - 交过去的是没做完、有日期有时间、还没过点的，按时间排，最多 60 条；改了就再交，没变不重复交；
// - 正好这一分钟到点的还在名单里，下一分钟才拿掉（系统慢半拍也弹得出来）；到点时说一声，好让 Dock 图标跳；
// - 铃铛：昨天和今天到过点、没做完的都在，软件关着时到点的也在；点开就是那一条；做完、删掉就没有了，读过的不再算未读；
// - 点系统通知：打开那一条；任务还没读出来就等读出来。
const assert = require('node:assert/strict');
const { h } = require('./helpers/board-page');
const { myTasksPage } = require('./helpers/my-tasks-page');
const at = text => new Date(`${text}:00+08:00`).getTime();

(async () => {
  const lab = await myTasksPage({ now:at('2026-12-23T10:30') });
  const { page, store, clock, errors, url } = lab;
  try {
    const save = task => store.save({ task }).task;
    const stored = title => store.list().tasks.find(task => task.title === title);
    save({ title:'前天的', dueOn:'2026-12-21', dueTime:'09:00' });
    save({ title:'昨晚的', dueOn:'2026-12-22', dueTime:'21:00' });
    const early = save({ title:'早上的', dueOn:'2026-12-23', dueTime:'09:00', category:'工作' });
    save({ title:'早上做完的', dueOn:'2026-12-23', dueTime:'09:10', status:'done' });
    save({ title:'全天的', dueOn:'2026-12-23' });
    const call = save({ title:'打电话', dueOn:'2026-12-23', dueTime:'10:32', category:'工作' });
    save({ title:'明早的', dueOn:'2026-12-24', dueTime:'08:00' });
    await page.addInitScript(() => {
      window.__sent = [];
      window.webkit = { messageHandlers:{ taskReminders:{ postMessage:body => window.__sent.push(JSON.parse(JSON.stringify(body))) } } };
      localStorage.setItem('ots-greet-v1', '2026-12-23');
    });
    await page.clock.install({ time:new Date(clock.now) });
    // 点了通知软件才起来：任务还没读出来时先记着。
    await page.addInitScript(id => { window.addEventListener('DOMContentLoaded', () => { if (!sessionStorage.getItem('opened')) { sessionStorage.setItem('opened', '1'); window.__loadedAtClick = myTaskState.loaded; window.otsOpenTaskReminder(id); } }); }, early.id);
    await page.goto(url);
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded && myTaskState.loaded);
    await page.waitForFunction(id => document.getElementById('page-my-tasks').classList.contains('active') && myTaskDraft?.id === id, early.id);
    assert.equal(await page.evaluate(() => window.__loadedAtClick), false);
    clock.now = at('2026-12-23T10:31');
    await page.clock.pauseAt(new Date(clock.now));
    await page.evaluate(() => setPage('order-list'));
    const forward = async ms => { clock.now += ms; await page.clock.runFor(ms); };
    const lists = () => page.evaluate(() => window.__sent.filter(body => body.reminders).map(body => body.reminders));
    const dues = () => page.evaluate(() => window.__sent.filter(body => body.due).length);
    const last = async () => (await lists()).at(-1).map(item => item.title);

    // 1. 第一次交过去的。
    assert.deepEqual(await lists(), [[
      { id:call.id, at:'2026-12-23 10:32', title:'到时间了：打电话', sub:'今天 10:32 · 工作' },
      { id:stored('明早的').id, at:'2026-12-24 08:00', title:'到时间了：明早的', sub:'今天 08:00' }
    ]]);
    // 改分类以外没变的（写一条没有时间的）不重复交。
    await page.evaluate(() => writeMyTasks('save', { task:{ title:'没有时间的', dueOn:'2026-12-25' } }));
    assert.equal((await lists()).length, 1);

    // 2. 铃铛：昨晚的、早上的。前天的、做完的、全天的不在。
    const cards = () => page.evaluate(() => uiNotifItems().filter(item => item.taskId).map(item => item.title));
    // 未读的任务提醒；红点按全部未读算，比它多出来的是别的提醒（备份、接口）。
    const others = await page.evaluate(() => { const read = uiNotifRead(); return uiNotifItems().filter(item => !item.taskId && !uiNotifIsRead(item, read)).length; });
    const badge = () => page.evaluate(() => { const el = document.getElementById('notifBadge'); return el.hidden ? 0 : Number(el.textContent); }).then(count => count - others);
    assert.deepEqual(await cards(), ['到时间了：早上的', '到时间了：昨晚的']);
    assert.equal(await badge(), 1, 'the one opened from its system notification counts as read');

    // 3. 到点：页面里弹、铃铛多一条、跟壳说一声；这一分钟里名单没动，下一分钟才拿掉。
    await forward(60000);
    await h.waitToast(page, '到时间了：打电话');
    assert.equal(await dues(), 1);
    assert.equal((await lists()).length, 1, 'the reminder due this minute stays scheduled');
    assert.deepEqual(await cards(), ['到时间了：打电话', '到时间了：早上的', '到时间了：昨晚的']);
    assert.equal(await badge(), 2);
    await forward(60000);
    assert.deepEqual(await last(), ['到时间了：明早的']);
    assert.equal(await dues(), 1);
    await h.clearToasts(page);

    // 4. 从铃铛打开：是那一条，算读过了；重新打开软件也还是读过的。
    await page.evaluate(() => uiToggleNotifs(true));
    const card = page.locator('#notifList .notif-card', { hasText:'到时间了：打电话' });
    assert.match((await card.innerText()).replace(/\s+/g, ' '), /到时间了：打电话 · 任务 今天 10:32 工作/);
    await card.click();
    await page.waitForFunction(id => document.getElementById('page-my-tasks').classList.contains('active') && myTaskDraft?.id === id && document.getElementById('notifPanel').hidden, call.id);
    assert.equal(await badge(), 1);

    // 5. 做完一条，铃铛里就没有了；撤销又回来，还是读过的。删掉也没有了。
    await page.evaluate(id => toggleMyTask(id), call.id);
    await h.endsOn(cards, ['到时间了：早上的', '到时间了：昨晚的']);
    await page.evaluate(id => toggleMyTask(id), call.id);
    await h.endsOn(cards, ['到时间了：打电话', '到时间了：早上的', '到时间了：昨晚的']);
    assert.equal(await badge(), 1);
    await page.evaluate(task => writeMyTasks('delete', { id:task.id, baseUpdatedAt:task.updatedAt }), stored('昨晚的'));
    await h.endsOn(cards, ['到时间了：打电话', '到时间了：早上的']);
    assert.equal(await badge(), 0);

    // 6. 改时间、做完、删掉都跟着交；多了只交最近的 60 条，按时间排。
    await page.evaluate(task => writeMyTasks('save', { task:{ ...task, dueTime:'07:00' }, baseUpdatedAt:task.updatedAt }), stored('明早的'));
    assert.deepEqual((await lists()).at(-1).map(item => item.at), ['2026-12-24 07:00']);
    for (let i = 69; i >= 0; i -= 1) save({ title:`第 ${i} 条`, dueOn:'2026-12-25', dueTime:`${String(10 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}` });
    await page.evaluate(() => loadMyTasks());
    const many = (await lists()).at(-1);
    assert.equal(many.length, 60);
    assert.deepEqual([many[0].title, many[1].title, many[59].title], ['到时间了：明早的', '到时间了：第 0 条', '到时间了：第 58 条']);

    // 7. 点系统通知时软件开着：直接打开那一条。
    await page.evaluate(() => { closeMyTask(); setPage('order-list'); });
    await page.evaluate(id => { window.otsOpenTaskReminder(id); }, stored('明早的').id);
    await page.waitForFunction(id => document.getElementById('page-my-tasks').classList.contains('active') && myTaskDraft?.id === id, stored('明早的').id);

    // 8. 重新打开软件：再交一次；读过的那条还是读过的。
    await page.reload();
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded && myTaskState.loaded);
    assert.equal((await lists()).length, 1);
    assert.equal(await page.evaluate(() => { const read = uiNotifRead(); return uiNotifItems().filter(item => item.taskId && !uiNotifIsRead(item, read)).length; }), 0);
    assert.deepEqual(errors, []);
    console.log('Task reminders UI test passed.');
  } finally {
    await lab.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
