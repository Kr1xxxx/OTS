#!/usr/bin/env node
// 任务页的看板：自己定的列（加、改名、挪、删，输入法选字的回车不算，最多 8 列）、卡片（勾选圈、第二行、逾期的红字）、
// 拖（换列、同一列换位置、进已完成、拖回来）、列底下加一条、列多了左右滚、两种主题。
// 接口用真的存储模块接住（见 helpers/my-tasks-page.js）。
const assert = require('node:assert/strict');
const { myTasksPage } = require('./helpers/my-tasks-page');
const { h } = require('./helpers/board-page');
const { inputMethod } = require('./helpers/input-method');

const at = text => Date.parse(`${text}:00+08:00`);

(async () => {
  // 2026-12-23 是周三。
  const { page, store, clock, state, writes, errors, open, close } = await myTasksPage({ now:at('2026-12-23T10:30'), viewport:{ width:1900, height:1000 } });
  try {
    const today = clock.now;
    const seed = (title, task = {}, when = '2026-12-10T09:00') => { clock.now = at(when); store.save({ task:{ title, ...task } }); clock.now = today; };
    seed('备份照片', { category:'个人', dueOn:'2026-12-23' });
    seed('预约体检', { category:'个人' });
    seed('订车票', { dueOn:'2026-12-30' });
    seed('写周报', { category:'工作', dueOn:'2026-12-23', repeat:'weekly' });
    seed('回工厂', { category:'工作', dueOn:'2026-12-22', status:'doing', priority:3 });
    seed('整理发票', { status:'doing' });
    seed('拍产品图', { status:'done' }, '2026-12-22T09:00');
    seed('去年的账', { status:'done' }, '2025-12-30T09:00');
    await open({ view:'board' });

    const stored = title => store.list().tasks.find(task => task.title === title);
    const inColumn = status => store.list().tasks.filter(task => task.status === status).map(task => task.title);
    const columnNames = () => store.list().columns.map(column => column.name);
    const heads = () => page.locator('#myTaskBoard .board-column-title').allInnerTexts();
    const idOf = name => name === '已完成' ? 'done' : store.list().columns.find(column => column.name === name).id;
    const col = name => page.locator(`#myTaskBoard [data-my-task-column="${idOf(name)}"]`);
    const cards = name => col(name).locator('.board-card-title').allTextContents();
    const focused = () => page.evaluate(() => { const el = document.activeElement; return `${el.closest('[data-my-task-column]')?.querySelector('.board-column-title').innerText || ''}|${el.className.split(' ').at(-1)}`; });
    const menu = async name => {
      await col(name).locator('.my-task-column-more').click();
      await h.settle(page, '.board-menu');
    };
    const pick = async (name, action) => {
      await menu(name);
      await page.locator('.board-menu [role="menuitem"]', { hasText:action }).click();
    };

    // 切换按钮带图标；三列：两列自己的加已完成，一样宽一样高。
    assert.equal(await page.locator('#myTaskView .segment-option .ui-icon').count(), 3);
    assert.deepEqual(await heads(), ['待开始', '进行中', '已完成']);
    assert.deepEqual([await cards('待开始'), await cards('进行中'), await cards('已完成')], [['备份照片', '预约体检', '订车票', '写周报'], ['回工厂', '整理发票'], ['拍产品图']]);
    const sizes = selector => page.locator(`#myTaskBoard ${selector}`).evaluateAll(els => new Set(els.map(el => `${Math.round(el.offsetWidth)}x${Math.round(el.offsetHeight)}`)).size);
    assert.deepEqual([await sizes('.board-column'), await sizes('.board-column-head'), await sizes('.board-card')], [1, 1, 1]);
    // 卡片左边是勾选圈，第二行逾期的是红的。
    const card = title => page.locator('#myTaskBoard .board-card', { hasText:title });
    const red = await card('回工厂').locator('.my-task-late').evaluate(el => getComputedStyle(el).color);
    assert.notEqual(red, await card('备份照片').locator('.oc-meta').evaluate(el => getComputedStyle(el).color));
    assert.equal(await page.locator('#myTaskBoard .board-card .my-task-check').count(), 7);

    // 「⋯」：第一列没有往左挪，最后一列没有往右挪，已完成没有「⋯」。键盘打开、走、Esc 回到按钮。
    const items = async name => { await menu(name); const list = await page.locator('.board-menu [role="menuitem"]').allInnerTexts(); await page.keyboard.press('Escape'); return list.map(text => text.trim()); };
    assert.deepEqual(await items('待开始'), ['改名', '往右挪', '删除这一列']);
    assert.deepEqual(await items('进行中'), ['改名', '往左挪', '删除这一列']);
    assert.equal(await col('已完成').locator('.my-task-column-more').count(), 0);
    await col('进行中').locator('.my-task-column-more').focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    // 改名：Esc 不改，焦点回到「⋯」。
    const nameInput = col('进行中').locator('.my-task-column-input');
    assert.equal(await nameInput.inputValue(), '进行中');
    await nameInput.fill('别的');
    await page.keyboard.press('Escape');
    assert.equal(await focused(), '进行中|my-task-column-more');
    assert.deepEqual([columnNames(), writes.length], [['待开始', '进行中'], 0]);
    // 空的、没变的都不存。
    await pick('进行中', '改名');
    await nameInput.fill('  ');
    await page.keyboard.press('Enter');
    await pick('进行中', '改名');
    await page.keyboard.press('Enter');
    assert.deepEqual([await heads(), writes.length], [['待开始', '进行中', '已完成'], 0]);
    // 重名：说一声，输入框和字都留着，改了再回车就好。
    await pick('进行中', '改名');
    await nameInput.fill('待开始');
    await page.keyboard.press('Enter');
    await h.waitToast(page, '已经有这一列了');
    assert.deepEqual([await nameInput.isVisible(), await nameInput.inputValue()], [true, '待开始']);
    await h.clearToasts(page);
    await nameInput.fill('在做的');
    await page.keyboard.press('Enter');
    await h.endsOn(heads, ['待开始', '在做的', '已完成']);
    await h.endsOn(focused, '在做的|my-task-column-more');
    // 点到别处也存。
    await pick('在做的', '改名');
    await col('在做的').locator('.my-task-column-input').fill('正在做');
    await page.locator('#myTaskSummary').click();
    await h.endsOn(columnNames, ['待开始', '正在做']);
    await h.endsOn(heads, ['待开始', '正在做', '已完成']);

    // 加一列：排在已完成前面。选字的回车不算；空着离开就收起。
    const add = page.locator('[data-my-task-column-add]');
    const addInput = page.locator('.my-task-column-add .my-task-column-input');
    await add.click();
    const ime = await inputMethod(page);
    await ime.compose('deng');
    await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', keyCode:229, isComposing:true, bubbles:true, cancelable:true })));
    assert.equal(columnNames().length, 2, 'Enter inside a composition adds no column');
    await ime.commit('等回复');
    await page.keyboard.press('Enter');
    await h.endsOn(heads, ['待开始', '正在做', '等回复', '已完成']);
    await h.endsOn(() => add.evaluate(el => el === document.activeElement), true);
    await add.click();
    await page.keyboard.press('Escape');
    assert.deepEqual([await addInput.isVisible(), await add.isVisible()], [false, true]);
    await add.click();
    await page.locator('#myTaskSummary').click();
    assert.deepEqual([await addInput.isVisible(), await add.isVisible()], [false, true]);
    // 没存成：字留着。
    state.broken = true;
    await add.click();
    await page.keyboard.type('采购');
    await page.keyboard.press('Enter');
    await h.waitToast(page, '没存进去：磁盘忙');
    assert.equal(await addInput.inputValue(), '采购');
    state.broken = false;
    await page.keyboard.press('Enter');
    await h.endsOn(columnNames, ['待开始', '正在做', '等回复', '采购']);
    await h.clearToasts(page);

    // 挪：往左、往右；焦点还在这一列的「⋯」上。
    await pick('等回复', '往左挪');
    await h.endsOn(heads, ['待开始', '等回复', '正在做', '采购', '已完成']);
    assert.equal(await focused(), '等回复|my-task-column-more');
    await pick('等回复', '往右挪');
    await h.endsOn(heads, ['待开始', '正在做', '等回复', '采购', '已完成']);
    assert.deepEqual(columnNames(), ['待开始', '正在做', '等回复', '采购']);
    assert.equal(await focused(), '等回复|my-task-column-more');

    // 拖：按下、分几步移到目标卡的上半或下半（没有卡就是列中间）、松手。松手前那条线画在要放的地方。
    const drag = async (title, name, target = null, half = 'before', line = true) => {
      const from = await h.center(page, `#myTaskBoard [data-my-task-id="${stored(title).id}"]`);
      const to = await (target ? card(target) : col(name).locator('.board-card-list')).boundingBox();
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x + 8, from.y + 8, { steps:2 });
      await page.waitForFunction(() => document.querySelector('#myTaskBoard .dragging'));
      await page.mouse.move(to.x + to.width / 2, to.y + to.height * (!target ? 0.6 : half === 'before' ? 0.25 : 0.75), { steps:10 });
      if (target && line) await page.waitForFunction(({ id, half }) => document.querySelector(`#myTaskBoard [data-my-task-id="${id}"]`).classList.contains(`drop-${half}`), { id:stored(target).id, half });
      if (!line) assert.equal(await page.locator('#myTaskBoard :is(.drag-over, .drop-before, .drop-after)').count(), 0);
      await page.mouse.up();
      await page.waitForFunction(() => !document.querySelector('#myTaskBoard :is(.dragging, .drag-over, .drop-before, .drop-after)'));
    };
    // 换一列：放在指定的那张前面；放进空的列。
    await drag('预约体检', '正在做', '整理发票', 'before');
    await h.endsOn(() => cards('正在做'), ['回工厂', '预约体检', '整理发票']);
    await drag('整理发票', '等回复');
    await h.endsOn(() => cards('等回复'), ['整理发票']);
    // 同一列换位置；放回原处什么都不存。
    await drag('订车票', '待开始', '备份照片', 'before');
    await h.endsOn(() => cards('待开始'), ['订车票', '备份照片', '写周报']);
    assert.deepEqual(inColumn(idOf('待开始')), ['订车票', '备份照片', '写周报']);
    const moves = writes.length;
    await drag('订车票', '待开始', '备份照片', 'before', false);
    assert.equal(writes.length, moves, 'dropping a card where it was saves nothing');
    // 拖进已完成就是做完了：能撤销；重复的任务在原来那一列出下一次。
    await drag('订车票', '已完成');
    await h.waitToast(page, '做完了：订车票');
    await h.endsOn(() => cards('已完成'), ['订车票', '拍产品图']);
    await h.clickUndo(page, '做完了：订车票');
    await h.endsOn(() => cards('待开始'), ['订车票', '备份照片', '写周报']);
    await drag('写周报', '已完成');
    await h.endsOn(() => cards('已完成'), ['写周报', '拍产品图']);
    await h.endsOn(() => cards('待开始'), ['订车票', '备份照片', '写周报']);
    assert.equal(store.list().tasks.find(task => task.title === '写周报' && task.status !== 'done').dueOn, '2026-12-30');
    // 从已完成拖回来，放进指定的列。
    await drag('拍产品图', '等回复', '整理发票', 'after');
    await h.endsOn(() => cards('等回复'), ['整理发票', '拍产品图']);
    assert.equal(stored('拍产品图').doneAt, '');
    await h.clearToasts(page);
    // 更早做完的在按钮后面；已完成那一列写着看的是哪一段。
    assert.equal(await col('已完成').locator('.my-task-column-note').innerText(), '最近 7 天');
    await page.locator('#myTaskBoard [data-my-task-action="older"]').click();
    assert.deepEqual(await cards('已完成'), ['写周报', '去年的账']);
    // 勾一下圈也是做完。
    await card('整理发票').locator('.my-task-check').click();
    await h.endsOn(() => cards('已完成'), ['整理发票', '写周报', '去年的账']);
    await h.clearToasts(page);

    // 列底下加一条：记进那一列，可以接着记；读回来重画时打了一半的字还在；Esc 收起。
    const waiting = col('等回复');
    await waiting.locator('[data-my-task-add]').click();
    await page.keyboard.type('问报价');
    await page.keyboard.press('Enter');
    await h.endsOn(() => cards('等回复'), ['拍产品图', '问报价']);
    await page.keyboard.type('打了一半');
    store.saveColumn({ column:{ name:'别处加的' } });
    await page.evaluate(() => loadMyTasks());
    await h.endsOn(heads, ['待开始', '正在做', '等回复', '采购', '别处加的', '已完成']);
    assert.equal(await waiting.locator('.my-tasks-add').inputValue(), '打了一半');
    assert.equal(await waiting.locator('.my-tasks-add').evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Escape');
    assert.deepEqual([await waiting.locator('.my-tasks-add').isVisible(), await waiting.locator('[data-my-task-add]').isVisible()], [false, true]);

    // 删一列：空的马上删；有任务的先问，取消什么都不动，确定就挪到第一列。
    await pick('采购', '删除这一列');
    await h.waitToast(page, '已删除「采购」');
    assert.deepEqual(columnNames(), ['待开始', '正在做', '等回复', '别处加的']);
    await pick('等回复', '删除这一列');
    await page.waitForFunction(() => document.getElementById('confirmModal').classList.contains('open'));
    assert.equal(await page.locator('#confirmTitle').innerText(), '删除「等回复」这一列？');
    assert.match(await page.locator('#confirmMessage').innerText(), /里面 2 条任务会挪到「待开始」/);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('confirmModal').classList.contains('open'));
    assert.equal(columnNames().includes('等回复'), true);
    await pick('等回复', '删除这一列');
    await page.waitForFunction(() => document.getElementById('confirmModal').classList.contains('open'));
    await h.settle(page, '#confirmModal');
    await page.locator('#confirmOkBtn').click();
    await h.endsOn(heads, ['待开始', '正在做', '别处加的', '已完成']);
    assert.deepEqual(await cards('待开始'), ['订车票', '备份照片', '写周报', '拍产品图', '问报价']);
    assert.equal(await focused(), '待开始|my-task-column-more');
    // 别处已经删掉的列：说一声，读回最新的。
    store.removeColumn({ id:idOf('别处加的') });
    await page.locator('#myTaskBoard .my-task-column-more').nth(2).click();
    await page.locator('.board-menu [role="menuitem"]', { hasText:'删除' }).click();
    await h.waitToast(page, '没存进去');
    await h.endsOn(heads, ['待开始', '正在做', '已完成']);
    await h.clearToasts(page);

    // 最多 8 列：加满了「加一列」不见，焦点在新的那一列；页面不横着撑开，看板自己滚，拖到边上也跟着滚。
    ['三', '四', '五', '六', '七'].forEach(name => store.saveColumn({ column:{ name } }));
    await page.evaluate(() => loadMyTasks());
    await h.endsOn(async () => (await heads()).length, 8);
    await add.click();
    await page.keyboard.type('八');
    await page.keyboard.press('Enter');
    await h.endsOn(async () => (await heads()).length, 9);
    await h.endsOn(focused, '八|my-task-column-more');
    assert.equal(await page.locator('.my-task-column-add').isVisible(), false);
    const wide = await page.evaluate(() => {
      const board = document.getElementById('myTaskBoard');
      return { page:document.documentElement.scrollWidth <= innerWidth, scrolls:board.scrollWidth > board.clientWidth, narrowest:Math.min(...[...board.querySelectorAll('.board-column')].map(el => el.offsetWidth)) };
    });
    assert.deepEqual(wide, { page:true, scrolls:true, narrowest:260 });
    await page.evaluate(() => { document.getElementById('myTaskBoard').scrollLeft = 0; });
    const from = await h.center(page, `#myTaskBoard [data-my-task-id="${stored('订车票').id}"]`);
    const box = await page.locator('#myTaskBoard').boundingBox();
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 8, from.y + 8, { steps:2 });
    await page.waitForFunction(() => document.querySelector('#myTaskBoard .dragging'));
    for (let step = 0; step < 400 && await page.evaluate(() => { const board = document.getElementById('myTaskBoard'); return board.scrollLeft + board.clientWidth < board.scrollWidth - 1; }); step += 1) {
      await page.mouse.move(box.x + box.width - 20 - step % 2, box.y + 200);
    }
    await page.mouse.move(box.x + box.width - 120, box.y + 210, { steps:3 });
    await page.mouse.up();
    await h.endsOn(() => stored('订车票').status, 'done', 'a card reaches a column that was out of sight');

    // 两种主题、最小的窗口和手机宽度：不撑开页面，头上的切换按钮都看得见。
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('#myTaskView button')].every(el => el.getBoundingClientRect().right <= innerWidth));
    for (const width of [1200, 390]) {
      await page.setViewportSize({ width, height:720 });
      assert.equal(await fits(), true, `the page fits at ${width}`);
    }
    await page.setViewportSize({ width:1900, height:1000 });
    const ink = () => page.locator('#myTaskBoard .board-card:not(.my-task-done) .board-card-title').first().evaluate(el => getComputedStyle(el).color);
    const light = await ink();
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await h.endsOn(async () => await ink() !== light, true);
    assert.deepEqual(errors, []);
    console.log('my-tasks board UI: ok');
  } finally {
    await close();
  }
})().catch(error => { console.error(error); process.exit(1); });
