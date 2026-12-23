#!/usr/bin/env node
// 任务页：侧栏的数、顶上记一条（输入法选字的回车不算）、清单分组和先后、逾期的字、做完和撤销、抽屉（改、必填、
// 没保存的提醒、别处改过、删除和撤销、新分类）、按分类看、清单 / 看板记得住、看板里拖（换列、同一列换位置、更早的）、
// 过了午夜重画、重新打开数据还在。
// 接口用真的存储模块（内存里的 SQLite）接住，页面看到的就是服务端会回的。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createMyTaskStore } = require('../mac-app/my-task-store');
const { launchBrowser, h, html } = require('./helpers/board-page');
const { inputMethod } = require('./helpers/input-method');

// 页面和存储都用这个钟：2026-12-23 是周三。
let now = Date.parse('2026-12-23T10:30:00+08:00');
const at = text => Date.parse(`${text}:00+08:00`);

(async () => {
  const browser = await launchBrowser();
  const errors = [];
  let context;
  try {
    const store = createMyTaskStore(new DatabaseSync(':memory:'), { now:() => now });
    const today = now;
    const seed = (title, task = {}, when = '2026-12-10T09:00') => { now = at(when); return store.save({ task:{ title, ...task } }).task; };
    seed('回工厂的样品意见', { category:'工作', dueOn:'2026-12-22', status:'doing', important:true, note:'第一行\n第二行' });
    seed('整理发票', { category:'工作', dueOn:'2026-12-23', status:'doing' });
    seed('备份照片', { category:'个人', dueOn:'2026-12-23' });
    seed('预约体检', { category:'个人', dueOn:'2026-12-23', important:true });
    seed('很久以前的事', { dueOn:'2026-12-13' });
    seed('订车票', { category:'个人', dueOn:'2026-12-30' });
    seed('看展会报名', { category:'工作', dueOn:'2026-12-31' });
    seed('续护照', { dueOn:'2027-02-03' });
    seed('学新课', { category:'学习' });
    seed('交水电费', { category:'个人', status:'done' }, '2026-12-17T09:00');
    seed('拍产品图', { category:'工作', status:'done' }, '2026-12-22T09:00');
    seed('换灯泡', { status:'done' }, '2026-12-16T23:00');
    seed('去年的账', { status:'done' }, '2025-12-30T09:00');
    now = today;

    let broken = false;
    const writes = [];
    context = await browser.newContext({ viewport:{ width:1440, height:1000 }, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(now));
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => { errors.push(`system dialog: ${dialog.message()}`); dialog.dismiss().catch(() => {}); });
    await page.route('**/*', async route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
      if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
      if (pathname.startsWith('/api/my-tasks')) {
        if (broken) return route.fulfill({ status:500, json:{ ok:false, message:'磁盘忙' } });
        const action = pathname.split('/')[3];
        try {
          if (!action) return route.fulfill({ json:store.list() });
          const body = request.postDataJSON();
          writes.push({ action, ...body });
          return route.fulfill({ json:action === 'save' ? store.save(body) : action === 'move' ? store.move(body) : store.remove(body) });
        } catch (error) {
          return route.fulfill({ status:error.status || 500, json:{ ...error.publicDetails, ok:false, message:error.message } });
        }
      }
      return route.fulfill({ json:{ ok:true } });
    });
    const url = 'http://127.0.0.1:47999/trade-order-system.html';
    const stored = title => store.list().tasks.find(task => task.title === title);
    const column = status => store.list().tasks.filter(task => task.status === status).map(task => task.title);
    const nav = () => page.locator('[data-nav-count="my-tasks"]').innerText();
    const summary = () => page.locator('#myTaskSummary').innerText();
    // 清单从上到下：分组行原样，任务是「标题｜第二行」。
    const list = () => page.locator('#myTaskList').evaluate(el => [...el.children].map(row => row.matches('.task')
      ? `${row.querySelector('.task-title > span').textContent}｜${row.querySelector('.task-sub').textContent}` : row.textContent.trim()));
    const titles = async () => (await list()).filter(line => line.includes('｜')).map(line => line.split('｜')[0]);
    const cards = status => page.locator(`[data-my-task-column="${status}"] .board-card-title`).allTextContents();
    const row = title => page.locator('#myTaskList .task', { hasText:title });
    const open = async target => {
      await target.click();
      await page.waitForFunction(() => document.getElementById('myTaskDrawer').classList.contains('open'));
      await h.settle(page, '#myTaskDrawer .subs-drawer');
    };
    const closed = () => page.waitForFunction(() => !document.getElementById('myTaskDrawer').classList.contains('open'));

    // 入口：开在工作台，侧栏的数已经有了（今天和以前到期、没做完的，5 条）；点进去标题是「任务」。
    await page.goto(`${url}#dashboard`);
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    await h.endsOn(nav, '5', 'the nav count is there before the page is opened');
    assert.deepEqual(await page.locator('.sidebar .nav-item').evaluateAll(items => items.slice(0, 3).map(el => el.dataset.page)), ['dashboard', 'my-tasks', 'order-list']);
    await page.locator('.nav-item[data-page="my-tasks"]').click();
    await row('学新课').waitFor();
    assert.equal(new URL(page.url()).hash, '#my-tasks');
    assert.equal(await page.locator('.page-title').innerText(), '任务');
    assert.equal(await summary(), '今天 5 条 · 逾期 2 条');

    // 分组、组里的先后、日期的写法。12 月 30 日是今天加 7 天，还在「接下来 7 天」里。
    assert.deepEqual(await list(), [
      '今天 · 5', '很久以前的事｜逾期 10 天', '回工厂的样品意见｜工作 · 逾期 1 天', '预约体检｜个人 · 今天', '整理发票｜工作 · 今天', '备份照片｜个人 · 今天',
      '接下来 7 天 · 1', '订车票｜个人 · 12月30日 周三',
      '以后 · 2', '看展会报名｜工作 · 12月31日', '续护照｜2027年2月3日',
      '没定日期 · 1', '学新课｜学习',
      '做完的 · 最近 7 天 2 条'
    ]);
    assert.deepEqual(await page.locator('#myTaskList .oc-pill').evaluateAll(pills => pills.map(el => el.closest('.task').querySelector('.task-title > span').textContent)), ['回工厂的样品意见', '预约体检']);
    // 红的只有逾期。
    const reds = await page.locator('#page-my-tasks').evaluate(el => {
      const red = getComputedStyle(el.querySelector('.my-task-late')).color;
      return [...el.querySelectorAll('*')].filter(node => node.offsetParent && getComputedStyle(node).color === red).map(node => node.textContent);
    });
    assert.deepEqual(reds, ['逾期 10 天', '逾期 1 天']);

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
    broken = true;
    await page.keyboard.type('买墨');
    await page.keyboard.press('Enter');
    await h.waitToast(page, '没记下');
    assert.equal(await add.inputValue(), '买墨');
    broken = false;
    await page.keyboard.press('Enter');
    await row('买墨').waitFor();
    await h.clearToasts(page);

    // 做完一条：侧栏少一条；撤销回到原来那一列、原来的位置。
    assert.deepEqual(column('doing'), ['回工厂的样品意见', '整理发票']);
    await row('回工厂的样品意见').locator('.my-task-check').click();
    await h.waitToast(page, '做完了：回工厂的样品意见');
    await h.endsOn(nav, '4');
    assert.equal(await summary(), '今天 4 条 · 逾期 1 条');
    assert.equal(stored('回工厂的样品意见').status, 'done');
    await h.clickUndo(page, '做完了：回工厂的样品意见');
    await h.endsOn(nav, '5');
    assert.deepEqual(column('doing'), ['回工厂的样品意见', '整理发票']);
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
      return [form.myTaskTitle.value, form.myTaskNote.value, form.myTaskDue.value, form.myTaskImportant.checked, document.getElementById('myTaskLate').textContent, otsUnsavedForms()];
    }), ['回工厂的样品意见', '第一行\n第二行', '2026-12-22', true, '逾期 1 天', []]);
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
    // 改标题、日期、重要、做到哪了，新加一个分类，一起保存。
    await title.fill('回工厂');
    await page.locator('#myTaskDue').fill('2026-12-25');
    await page.waitForFunction(() => document.getElementById('myTaskLate').hidden);
    await drawer.locator('[data-my-task-category-add]').click();
    await page.locator('#myTaskCategoryNew').fill('工厂');
    await page.keyboard.press('Enter');
    assert.equal(await drawer.locator('#myTaskCategories [aria-pressed="true"]').innerText(), '工厂');
    await drawer.locator('#myTaskStatus [data-value="todo"]').click();
    await page.locator('#myTaskSave').click();
    await closed();
    const saved = stored('回工厂');
    assert.deepEqual([saved.dueOn, saved.category, saved.status, saved.important, saved.note], ['2026-12-25', '工厂', 'todo', true, '第一行\n第二行']);
    await h.endsOn(async () => (await list()).slice(5, 7), ['接下来 7 天 · 2', '回工厂｜工厂 · 12月25日 周五']);

    // 别的窗口改过：不盖掉，说清楚；关掉重开是最新的。
    await open(row('整理发票').locator('.task-main'));
    const other = stored('整理发票');
    store.save({ task:{ ...other, title:'整理全年发票' }, baseUpdatedAt:other.updatedAt });
    await title.fill('整理一下');
    await page.locator('#myTaskSave').click();
    await h.endsOn(() => page.locator('#myTaskError').innerText(), /别处改过/);
    assert.ok(stored('整理全年发票'));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('confirmModal').classList.contains('open'));
    await h.settle(page, '#confirmModal');
    await page.locator('#confirmModal button', { hasText:'放弃修改' }).click();
    await closed();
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

    // 按分类看：工作、个人一直在前，后面按先用的在前。看着某个分类时记的就是那个分类，两种看法都跟着筛。
    const filters = page.locator('#myTaskFilter button');
    assert.deepEqual(await filters.allInnerTexts(), ['全部', '工作', '个人', '工厂', '学习']);
    await filters.filter({ hasText:'个人' }).click();
    assert.equal(await summary(), '今天 2 条');
    assert.deepEqual(await titles(), ['预约体检', '备份照片', '订车票']);
    await add.fill('洗车');
    await add.press('Enter');
    await row('洗车').waitFor();
    assert.equal(stored('洗车').category, '个人');
    assert.equal(await nav(), '4', 'the nav count is about every category');

    // 看板：三列；头一样高；卡片一样高。
    const view = name => page.locator(`[data-my-task-view="${name}"]`);
    await view('board').click();
    assert.deepEqual([await cards('todo'), await cards('doing'), await cards('done')], [['备份照片', '预约体检', '订车票', '洗车'], [], ['交水电费']]);
    await filters.filter({ hasText:'全部' }).click();
    assert.deepEqual([await cards('todo'), await cards('doing'), await cards('done')], [column('todo'), column('doing'), ['拍产品图', '交水电费']]);
    assert.equal(await page.locator('#myTaskList').isVisible(), false);
    const heights = selector => page.locator(`#myTaskBoard ${selector}`).evaluateAll(els => new Set(els.map(el => Math.round(el.offsetHeight))).size);
    assert.deepEqual([await heights('.board-column-head'), await heights('.board-column'), await heights('.board-card')], [1, 1, 1]);

    // 拖：按下、分几步移到目标卡的上半或下半（没有卡就是列中间）、松手。松手前那条线画在要放的地方。
    const drag = async (title, status, target = null, half = 'before', line = true) => {
      const id = stored(title).id;
      const from = await h.center(page, `#myTaskBoard [data-my-task-id="${id}"]`);
      const to = target ? await page.locator(`#myTaskBoard [data-my-task-id="${stored(target).id}"]`).boundingBox()
        : await page.locator(`[data-my-task-column="${status}"] .board-card-list`).boundingBox();
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x + 8, from.y + 8, { steps:2 });
      await page.waitForFunction(id => document.querySelector(`#myTaskBoard [data-my-task-id="${id}"]`).classList.contains('dragging'), id);
      await page.mouse.move(to.x + to.width / 2, to.y + to.height * (!target ? 0.6 : half === 'before' ? 0.25 : 0.75), { steps:10 });
      if (target && line) await page.waitForFunction(({ id, half }) => document.querySelector(`#myTaskBoard [data-my-task-id="${id}"]`).classList.contains(`drop-${half}`), { id:stored(target).id, half });
      if (!line) assert.equal(await page.locator('#myTaskBoard :is(.drag-over, .drop-before, .drop-after)').count(), 0);
      await page.mouse.up();
      await page.waitForFunction(() => !document.querySelector('#myTaskBoard :is(.dragging, .drag-over, .drop-before, .drop-after)'));
    };
    // 换一列，放在指定的那张前面。
    assert.deepEqual(column('doing'), ['整理全年发票']);
    await drag('学新课', 'doing', '整理全年发票', 'before');
    await h.endsOn(() => cards('doing'), ['学新课', '整理全年发票']);
    assert.deepEqual(column('doing'), ['学新课', '整理全年发票']);
    // 同一列里往下、往上换位置。
    await drag('学新课', 'doing', '整理全年发票', 'after');
    await h.endsOn(() => cards('doing'), ['整理全年发票', '学新课']);
    const before = column('todo');
    await drag(before[2], 'todo', before[0], 'before');
    await h.endsOn(() => cards('todo'), [before[2], before[0], before[1], ...before.slice(3)]);
    assert.deepEqual(column('todo'), await cards('todo'));
    // 放回原处：不画线，什么都不存。
    const moves = writes.length;
    await drag(before[2], 'todo', before[0], 'before', false);
    assert.equal(writes.length, moves, 'dropping a card where it was saves nothing');
    // 拖到已完成：算今天做完，排最前；清单里也是。
    await drag('备份照片', 'done');
    await h.endsOn(() => cards('done'), ['备份照片', '拍产品图', '交水电费']);
    assert.equal(await page.locator('[data-my-task-column="done"] .oc-meta').first().innerText(), '个人 · 今天');
    assert.equal(await nav(), '3');
    // 更早做完的在按钮后面。
    await page.locator('#myTaskBoard [data-my-task-action="older"]').click();
    assert.deepEqual(await cards('done'), ['备份照片', '拍产品图', '交水电费', '去年的账']);
    // 列底下加一条：记进那一列；Esc 收起。
    const doing = page.locator('[data-my-task-column="doing"]');
    await doing.locator('[data-my-task-add]').click();
    await page.keyboard.type('写周报');
    await page.keyboard.press('Enter');
    await h.endsOn(() => cards('doing'), ['整理全年发票', '学新课', '写周报']);
    await page.keyboard.press('Escape');
    assert.equal(await doing.locator('.my-tasks-add').isVisible(), false);
    assert.equal(await doing.locator('[data-my-task-add]').isVisible(), true);
    // 点卡片也是抽屉；没改过，Esc 直接关。
    await open(page.locator('#myTaskBoard .board-card', { hasText:'写周报' }));
    assert.equal(await title.inputValue(), '写周报');
    await page.keyboard.press('Escape');
    await closed();

    // 重新打开：还是看板，数据都在；切回清单，和看板是同一批。
    assert.equal(await page.evaluate(() => localStorage.getItem('ots-my-tasks-view-v1')), 'board');
    await page.reload();
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
    await h.endsOn(() => cards('doing'), ['整理全年发票', '学新课', '写周报']);
    assert.ok(await view('board').evaluate(el => el.classList.contains('active')));
    await view('list').click();
    const unfinished = store.list().tasks.filter(task => task.status !== 'done').map(task => task.title);
    assert.deepEqual((await titles()).sort(), unfinished.sort());

    // 过了午夜：不用动，数和日期自己变。
    assert.equal(await summary(), '今天 3 条 · 逾期 1 条');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    now = at('2026-12-24T00:01');
    await page.clock.setFixedTime(new Date(now));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await h.endsOn(summary, '今天 3 条 · 逾期 3 条');
    assert.ok((await list()).includes('整理全年发票｜工作 · 逾期 1 天'));
    now = at('2026-12-25T00:01');
    await page.clock.setFixedTime(new Date(now));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await h.endsOn(nav, '4', 'the nav count follows the day');

    // 读不出来：说一声，已经有的还在。
    broken = true;
    await page.evaluate(() => { setPage('dashboard'); setPage('my-tasks'); });
    await h.endsOn(() => page.locator('#myTaskPageError').innerText(), /任务没读出来：磁盘忙/);
    assert.ok((await titles()).length);
    broken = false;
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
    await context?.close();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
