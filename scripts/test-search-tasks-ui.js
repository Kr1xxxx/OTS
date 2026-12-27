#!/usr/bin/env node
// 顶栏搜索里的任务、续费、费用，和 ⌘↵ 记成任务：
// - 三样都列得出来，↵ 打开对的那一条；做完的任务排在后面；费用第一次打开搜索时才读，读回来自己补上；
// - 侧栏每一页都有入口，名字和页面顶上写的一样，以前的叫法也搜得到；记任务、新增续费项、记一笔费用；
// - ⌘↵ 记下的字段对、人留在原来那一页；输入法选字时不算；一个字也不当任务；没记成字还在；
// - 都不进 state，也不触发 /api/save。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createCostStore } = require('../mac-app/cost-store');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { h } = require('./helpers/board-page');
const { inputMethod } = require('./helpers/input-method');
const { myTasksPage } = require('./helpers/my-tasks-page');
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

(async () => {
  // 2026-12-23 周三 10:00。
  const lab = await myTasksPage({ now:new Date('2026-12-23T10:00:00+08:00').getTime() });
  const { page, store, state:server, writes, errors } = lab;
  try {
    const costs = createCostStore(new DatabaseSync(':memory:'));
    costs.save({ book:'platform', item:{ kind:'base', name:'年费 华东', amount:12000, startsOn:'2024-06-01', endsOn:'2025-05-31' } });
    costs.save({ book:'company', item:{ kind:'rent', per:'month', name:'华东办公室', amount:2000, startsOn:'2026-01-01', endsOn:'2026-12-31' } });
    const subs = createSubscriptionStore(new DatabaseSync(':memory:'));
    subs.save({ name:'云服务器 华东', amount:25, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:'2026-01-25', category:'服务器', provider:'Example Cloud', color:'#2f6fde' });
    const reads = { costs:0 };
    let saves = 0;
    let releaseCosts;
    const costsHeld = new Promise(resolve => { releaseCosts = resolve; });
    await page.route('**/api/costs', async route => { reads.costs += 1; await costsHeld; return route.fulfill({ json:costs.list() }); });
    await page.route('**/api/subscriptions', route => route.fulfill({ json:subs.list() }));
    await page.route('**/api/save', route => { saves += 1; return route.fulfill({ json:{ ok:true, revision:route.request().postDataJSON().baseRevision + 1 } }); });

    const save = task => store.save({ task }).task;
    const task = save({ title:'华东客户发样品', dueOn:'2026-12-23', dueTime:'15:00', category:'工作', note:'顺丰到付', subtasks:[{ title:'拍照', done:true }, { title:'称重', done:false }] });
    save({ title:'华东', status:'done' });
    await lab.open();
    await page.evaluate(() => setPage('order-list'));
    await page.evaluate(() => window.flushPendingSave?.());
    const savesBefore = saves;

    const input = page.locator('#searchInput');
    const panel = page.locator('#globalSearchPanel');
    const type = async text => {
      await page.keyboard.press(`${mod}+k`);
      await page.waitForFunction(() => document.activeElement?.id === 'searchInput');
      await input.fill('');
      await page.keyboard.type(text);
      await page.waitForFunction(text => document.getElementById('globalSearchPanel').classList.contains('open') && globalSearchRenderedQuery === text, text);
    };
    const results = () => page.evaluate(() => currentGlobalSearchResults.map(item => `${item.type}:${item.title}`));
    const line = text => panel.locator('.global-search-result', { hasText:text });
    const activePage = () => page.evaluate(() => document.querySelector('.page.active').id);
    // 选中写着 text 的那一条，按回车。
    const openResult = async (type, title) => {
      const index = await page.evaluate(([type, title]) => currentGlobalSearchResults.findIndex(item => item.type === type && item.title === title), [type, title]);
      assert.ok(index >= 0, `${type} ${title} is listed`);
      while (await page.evaluate(() => globalSearchActiveIndex) !== index) await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
    };

    // 费用还没读回来：任务、续费先列出来，选中的一条在费用补进来以后还是它。
    await type('华东');
    assert.deepEqual((await results()).filter(item => /^(mytask|renewal|cost):/.test(item)).sort(), ['mytask:华东', 'mytask:华东客户发样品', 'renewal:云服务器 华东']);
    assert.ok((await results()).indexOf('mytask:华东客户发样品') < (await results()).indexOf('mytask:华东'), 'a finished task comes after open ones, however well it matches');
    await page.keyboard.press('ArrowUp');
    const picked = await page.evaluate(() => currentGlobalSearchResults[globalSearchActiveIndex].title);
    releaseCosts();
    await page.waitForFunction(() => currentGlobalSearchResults.some(item => item.type === 'cost'));
    assert.equal(await page.evaluate(() => currentGlobalSearchResults[globalSearchActiveIndex].title), picked);
    assert.equal(reads.costs, 1);
    const text = (await panel.innerText()).replace(/\s*\n\s*/g, '\n');
    assert.match(text, /任务 · 2\n/);
    assert.match(text, /华东客户发样品\n工作 · 今天 15:00 · 小步骤 1\/2/);
    assert.match(text, /华东\n今天做完\n已完成/);
    assert.match(text, /云服务器 华东\n\$25\.00 · 服务器 · 12-25 2 天后扣费/);
    assert.match(text, /年费 华东\n¥12,000 · 2024-06-01 至 2025-05-31\n平台费用/);
    // 名字里对上的那一段标出来；名字和打的字都当纯文字，带尖括号也不会变成标签。
    assert.deepEqual([...new Set(await panel.locator('.global-search-title mark').allInnerTexts())], ['华东']);
    assert.deepEqual(await page.evaluate(() => [globalSearchTitleHtml('Bella <b>Hair', 'HAIR'), globalSearchTitleHtml('a<b>c', '<b>'), globalSearchTitleHtml('订单', 'dd'), globalSearchTitleHtml('订单', '')]),
      ['Bella &lt;b&gt;<mark>Hair</mark>', 'a<mark>&lt;b&gt;</mark>c', '订单', '订单']);
    assert.match(text, /华东办公室\n¥2,000 \/ 月 · 2026-01-01 至 2026-12-31\n公司成本/);

    // ↵ 打开对的那一条：任务的详情、续费的详情、费用那一页算得到它的那一年。
    await openResult('mytask', '华东客户发样品');
    await page.waitForFunction(id => document.getElementById('page-my-tasks').classList.contains('active') && myTaskDraft?.id === id, task.id);
    await type('华东');
    await openResult('renewal', '云服务器 华东');
    await page.waitForFunction(() => document.getElementById('page-subscriptions').classList.contains('active') && document.getElementById('subscriptionDrawer').contains(document.activeElement));
    assert.match(await page.locator('#subscriptionDrawer').innerText(), /云服务器 华东/);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('subscriptionDrawer')).visibility === 'hidden');
    const year = book => page.locator(`.cost-page[data-cost-book="${book}"] .cost-year-title`).innerText();
    for (const [query, book, expected] of [['年费 华东', 'platform', '2025年'], ['华东办公室', 'company', '2026年']]) {
      await type(query);
      await openResult('cost', await page.evaluate(() => currentGlobalSearchResults.find(item => item.type === 'cost').title));
      await page.waitForFunction(book => document.getElementById(`page-${book}`).classList.contains('active'), book);
      assert.equal(await year(book), expected);
    }
    // 备注、小步骤、服务商、类别也搜得到。
    for (const [query, expected] of [['顺丰', 'mytask:华东客户发样品'], ['称重', 'mytask:华东客户发样品'], ['Example Cloud', 'renewal:云服务器 华东'], ['房租', 'cost']]) {
      await type(query);
      assert.ok((await results()).some(item => item.startsWith(expected)), `${query}: ${await results()}`);
    }

    // 全部搜索结果那一页也有这三类。
    await type('华东');
    await panel.locator('[data-open-full-search]').click();
    await page.waitForFunction(() => document.querySelector('.page.active').id === 'page-search-results');
    for (const [kind, count] of [['mytask', 2], ['renewal', 1], ['cost', 2]]) {
      await page.locator(`#fullSearchTypeFilters [data-full-search-type="${kind}"]`).click();
      assert.equal(await page.locator('#fullSearchResultGroups .full-search-result, #fullSearchResultGroups [data-full-search-index]').count(), count, kind);
    }

    // 侧栏每一页都有入口，名字和页面顶上写的一样；以前的叫法也搜得到。
    const missing = await page.evaluate(() => {
      const listed = new Map(globalSearchPageDefs.map(item => [item.page, item.title]));
      return [...new Set([...document.querySelectorAll('.nav [data-page]')].map(el => el.dataset.page))].filter(name => {
        setPage(name);
        return listed.get(name) !== document.querySelector('.page-title').textContent.trim();
      }).map(name => `${name}: ${listed.get(name)} / ${document.querySelector('.page-title').textContent.trim()}`);
    });
    assert.deepEqual(missing, []);
    await page.evaluate(() => setPage('order-list'));
    for (const [query, title] of [['任务', '任务'], ['rw', '任务'], ['金额统计', '金额统计'], ['数据与目标', '金额统计'], ['续费', '续费列表'], ['订阅', '续费列表']]) {
      await type(query);
      assert.ok((await results()).includes(`page:${title}`), `${query}: ${await results()}`);
    }

    // 打页面的名字回车，开的是那一页，不是名字里带着这几个字的动作（以前「续费」回车弹出新增续费项的表单）。
    for (const [query, first] of [['续费', 'page:续费列表'], ['费用', 'page:平台费用'], ['任务', 'page:任务'], ['订单', 'page:订单'], ['新建', 'action:新建订单'], ['新增', 'action:新增续费项'], ['记一', 'action:记一笔费用']]) {
      await type(query);
      assert.equal((await results())[0], first, `${query}: ${await results()}`);
    }
    await type('续费');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('page-subscriptions').classList.contains('active'));
    assert.equal(await page.locator('.modal-backdrop.open').count(), 0, 'typing the page name opens the page only');
    await page.evaluate(() => setPage('order-list'));

    // 三个动作。
    await type('记任务');
    assert.equal((await results())[0], 'action:记任务');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.id === 'myTaskAdd');
    await page.locator('[data-my-task-view="board"]').click();
    await type('记任务');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.closest('#myTaskBoard [data-my-task-column]') && document.activeElement.matches('input'));
    await page.keyboard.press('Escape');
    await page.locator('[data-my-task-view="calendar"]').click();
    await type('记任务');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.matches('input, textarea') && document.activeElement.id !== 'searchInput');
    await page.keyboard.press('Escape');
    await page.locator('[data-my-task-view="list"]').click();
    await type('新增续费项');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('page-subscriptions').classList.contains('active') && document.getElementById('subscriptionEditModal').contains(document.activeElement));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.modal-backdrop.open'));
    await page.evaluate(() => setPage('company'));
    await type('记一笔费用');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.modal-backdrop.open')?.contains(document.activeElement));
    assert.equal(await activePage(), 'page-company');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.modal-backdrop.open'));

    // ⌘↵ 记成任务：人留在订单页，字段对，搜的字清掉。
    await page.evaluate(() => { setPage('order-list'); document.querySelectorAll('#toast .toast-item').forEach(el => el.remove()); });
    const capture = panel.locator('[data-global-search-capture]');
    const saved = title => store.list().tasks.find(item => item.title === title);
    const count = () => writes.filter(write => write.action === 'save').length;
    const before = count();
    await type('明天下午3点 给工厂打电话 !高 #工作');
    assert.match(await capture.innerText(), /记成任务：给工厂打电话/);
    assert.deepEqual(await capture.locator('.oc-pill').allInnerTexts(), ['12月24日 周四', '15:00', '优先级 高', '分类 工作']);
    assert.equal(await panel.locator('.global-search-empty').count(), 0, 'a sentence with a date is not a failed search');
    assert.equal(await capture.locator('kbd').innerText(), '⌘↵');
    await page.keyboard.press(`${mod}+Enter`);
    await h.waitToast(page, '记下了：给工厂打电话');
    assert.match(await page.locator('#toast .toast-item', { hasText:'记下了' }).innerText(), /12月24日 周四 15:00 · 优先级 高 · 工作/);
    const made = saved('给工厂打电话');
    assert.deepEqual([made.dueOn, made.dueTime, made.priority, made.category, made.status], ['2026-12-24', '15:00', 3, '工作', 'todo']);
    assert.equal(count(), before + 1);
    assert.equal(await activePage(), 'page-order-list');
    assert.equal(await input.inputValue(), '');
    assert.equal(await panel.evaluate(el => el.classList.contains('open')), false);
    // 提示上的「打开」去到那一条。
    await page.locator('#toast .toast-item', { hasText:'记下了' }).locator('button', { hasText:'打开' }).click();
    await page.waitForFunction(id => document.getElementById('page-my-tasks').classList.contains('active') && myTaskDraft?.id === id, made.id);
    await h.clearToasts(page);
    await page.evaluate(() => setPage('order-list'));

    // 点那一行也一样。普通的字没认出什么：照样说没有找到，也能记。
    await type('zzqq 买胶带');
    assert.equal(await panel.locator('.global-search-empty').count(), 1);
    await capture.click();
    await h.waitToast(page, '记下了：zzqq 买胶带');
    assert.equal(saved('zzqq 买胶带').dueOn, '');
    await h.clearToasts(page);

    // 只有一个字：没有这一行，⌘↵ 什么都不做。
    const steady = count();
    await type('买');
    assert.equal(await capture.count(), 0);
    await page.keyboard.press(`${mod}+Enter`);
    // 输入法选字时按回车是选字，不是记任务。
    await type('买');
    const ime = await inputMethod(page);
    await ime.compose('jiaodai');
    await input.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', code:'Enter', keyCode:229, metaKey:true, isComposing:true, bubbles:true, cancelable:true })));
    await ime.commit('胶带');
    await page.waitForFunction(() => globalSearchRenderedQuery === '买胶带');
    assert.equal(count(), steady);
    // 没记成：字还在，面板还开着，再按一次就记下。连按两下只记一条。
    server.broken = true;
    await page.keyboard.press(`${mod}+Enter`);
    await h.waitToast(page, '没记下：磁盘忙');
    assert.equal(await input.inputValue(), '买胶带');
    server.broken = false;
    await page.evaluate(() => { captureGlobalSearchTask(); captureGlobalSearchTask(); });
    await h.waitToast(page, '记下了：买胶带');
    assert.equal(store.list().tasks.filter(item => item.title === '买胶带').length, 1);

    // 普通回车照旧打开第一条，不记任务。
    const last = count();
    await type('订单');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.getElementById('globalSearchPanel').classList.contains('open'));
    assert.equal(count(), last);

    // 都不进订单数据，也没有触发订单数据的保存。
    assert.equal(await page.evaluate(() => /华东|胶带/.test(JSON.stringify(state))), false);
    await page.evaluate(() => window.flushPendingSave?.());
    assert.equal(saves, savesBefore);
    assert.equal(await line('不存在的').count(), 0);
    assert.deepEqual(errors, []);
    console.log('Search for tasks, renewals and costs UI test passed.');
  } finally {
    await lab.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
