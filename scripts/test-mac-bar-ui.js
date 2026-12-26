#!/usr/bin/env node
// 菜单栏图标和全局快捷键在页面里的那一半（壳用假的 macBar 接住；壳画得对不对、键按了有没有反应看 smoke-test-real-app.js）：
// - 交给壳的一份：今天和逾期的任务、要收的钱、在路上的货，数字和工作台、每日简报一致；没变不重复交，改了马上交；
// - 壳问的三件事：认一行字、存下、勾掉一条（再点一下撤销，会重复的把长出来的下一次收回）；没成时说原因；
// - 藏起金额时菜单里也盖住；没登录时什么都不列、也不能记；
// - 点一单打开它的收款页，有窗口开着不盖住；设置里改了马上算数，键被占用时写出来。
const assert = require('node:assert/strict');
const { myTasksPage } = require('./helpers/my-tasks-page');
const at = text => new Date(`${text}:00+08:00`).getTime();

const order = (id, client, extra) => ({
  id, num:`K${id}`, client, amount:1000, paidAmount:0, currency:'USD', stage:'balance', orderType:'定金订单', productType:'假发', paymentChannel:'PayPal', logisticsStatus:'未发货',
  createdAt:'2026-09-14', orderMonth:'2026-09', updated:'2026-12-23 09:00', logs:[], shipments:[], attachments:[], owner:'', country:'', note:'', ...extra
});
const orders = [
  order('1', 'Harbor Hair', { amount:2575 }), order('2', 'Coral Lash', { amount:1900.5 }), order('3', 'Sable Salon'), order('4', 'Indigo Beauty', { currency:'EUR' }),
  order('5', 'Velvet Wigs', { stage:'shipment', paidAmount:1000, logisticsStatus:'派送中', shipments:[{ trackingNumber:'1234567890', carrier:'DHL', status:'派送中', shippedAt:'2026-12-20', updated:'2026-12-23 08:00' }] })
];

(async () => {
  const lab = await myTasksPage({ now:at('2026-12-23T14:30') });
  const { page, store, clock, state:backend, errors } = lab;
  try {
    const task = item => store.save({ task:item }).task;
    task({ title:'报税资料', dueOn:'2026-12-21', priority:2 });
    const daily = task({ title:'看邮件', dueOn:'2026-12-23', repeat:'daily' });
    task({ title:'和工厂对交期', dueOn:'2026-12-23', dueTime:'15:00', priority:3 });
    task({ title:'打电话', dueOn:'2026-12-23', dueTime:'14:00' });
    task({ title:'拍样品图', dueOn:'2026-12-24' });
    await page.route('**/api/data', route => route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders, customers:{}, trashOrders:[], deletedOrders:[], doneTasks:{}, demoCleared:true, demoCustomersCleared:true } } }));
    await page.addInitScript(() => {
      window.__bar = [];
      window.webkit = { messageHandlers:{ macBar:{ postMessage:body => window.__bar.push(JSON.parse(JSON.stringify(body))) } } };
      localStorage.setItem('ots-greet-v1', '2026-12-23');
    });
    await lab.open();
    const bar = () => page.evaluate(() => window.__bar.at(-1));
    const times = () => page.evaluate(() => window.__bar.length);
    const ask = (name, ...values) => page.evaluate(([fn, list]) => window[fn](...list), [name, values]);

    // 1. 交过去的一份。
    await page.evaluate(() => syncMacBar());
    const first = await bar();
    assert.deepEqual({ icon:first.icon, hotKey:first.hotKey, keepRunning:first.keepRunning, note:first.note }, { icon:true, hotKey:'alt+cmd+K', keepRunning:true, note:'' });
    assert.deepEqual([first.count, first.tasksHead, first.moreTasks], [4, '今天 3 条 · 逾期 1 条', 0]);
    assert.deepEqual(first.tasks.map(item => [item.title, item.when, item.late, item.priority]), [
      ['报税资料', '逾期 2 天', true, 2], ['打电话', '今天 14:00 已过', true, 0], ['和工厂对交期', '15:00', false, 3], ['看邮件', '今天', false, 0]
    ]);
    assert.deepEqual([first.dueHead, first.due.length, first.moreDue, first.foot], ['4 笔', 3, 1, '在路上 1 票 · 1 票派送中']);
    assert.deepEqual([first.due[0].name, first.due[0].amount], ['Harbor Hair', '$2,575 USD']);
    assert.equal(first.dueHead, await page.evaluate(() => dailyBrief(datePickerToday()).rows[0].title.replace('要收的钱 ', '')), 'the same orders as in the daily brief');
    const before = await times();
    await page.evaluate(() => { syncMacBar(); window.otsRefreshMacBar(); });
    assert.equal(await times(), before, 'nothing changed, nothing sent');

    // 2. 认一行字，存下。
    const line = '明天15:00 给 Luna 寄样品 !高';
    const read = await ask('otsReadQuickTask', line);
    assert.equal(read.ok, true);
    assert.deepEqual(read.chips.map(chip => [chip.text, chip.alert]), [['12月24日 周四', false], ['15:00', false], ['优先级 高', true]]);
    assert.deepEqual((await ask('otsReadQuickTask', '买胶水')).chips, []);
    const saved = await ask('otsSaveQuickTask', line);
    assert.equal(saved.ok, true);
    assert.match(saved.text, /^记下了：给 Luna 寄样品 · .*15:00 · 优先级 高$/);
    const luna = store.list().tasks.find(item => item.title === '给 Luna 寄样品');
    assert.deepEqual([luna.dueOn, luna.dueTime, luna.priority], ['2026-12-24', '15:00', 3]);
    assert.equal((await ask('otsSaveQuickTask', '今天 买胶水')).ok, true);
    assert.equal((await bar()).count, 5, 'a task for today is counted at once');
    backend.broken = true;
    assert.deepEqual(await ask('otsSaveQuickTask', '没存成的'), { ok:false, text:'磁盘忙' });
    backend.broken = false;

    // 3. 勾掉、撤销。会重复的：下一次长出来又收回。
    const count = store.list().tasks.length;
    assert.equal((await ask('otsFinishTask', daily.id, true)).ok, true);
    assert.equal((await bar()).count, 4);
    assert.equal(store.list().tasks.length, count + 1, 'the next one of a repeating task');
    assert.equal((await ask('otsFinishTask', daily.id, false)).ok, true);
    const back = store.list().tasks;
    assert.deepEqual([back.length, back.find(item => item.id === daily.id).status, (await bar()).count], [count, daily.status, 5]);
    // 点两下很快：第二下等第一下存完。
    const both = await page.evaluate(id => Promise.all([window.otsFinishTask(id, true), window.otsFinishTask(id, false)]), daily.id);
    assert.deepEqual([both.map(item => item.ok), store.list().tasks.length, store.list().tasks.find(item => item.id === daily.id).status], [[true, true], count, daily.status]);
    assert.deepEqual(await ask('otsFinishTask', 'gone', true), { ok:false, text:'这条任务已在别处删掉了' });

    // 4. 超过 6 条时写还有几条。
    for (let index = 0; index < 3; index += 1) task({ title:`杂事 ${index}`, dueOn:'2026-12-23' });
    await page.evaluate(() => loadMyTasks());
    assert.deepEqual([(await bar()).tasks.length, (await bar()).moreTasks, (await bar()).count], [6, 2, 8]);

    // 5. 藏起金额：马上盖住，名字还在。
    await page.evaluate(() => toggleAmountsHidden());
    assert.deepEqual([(await bar()).due[0].name, (await bar()).due[0].amount], ['Harbor Hair', '•••• USD']);
    await page.evaluate(() => toggleAmountsHidden());

    // 6. 点一单：到它的收款页；有窗口开着就说一声，不盖住。
    await ask('otsOpenDueOrder', '2');
    assert.deepEqual(await page.evaluate(() => [detailOrderId, uiDetailTab.current, document.getElementById('orderDetailDrawer').classList.contains('open')]), ['2', 'payment', true]);
    await ask('otsOpenDueOrder', '1');
    assert.equal(await page.evaluate(() => detailOrderId), '1', 'another order takes its place');
    await page.evaluate(() => { closeOrderDetail(); openOrder(); });
    await page.waitForSelector('#orderModal.open');
    await ask('otsOpenDueOrder', '2');
    assert.equal(await page.evaluate(() => document.getElementById('orderDetailDrawer').classList.contains('open')), false);
    await page.waitForFunction(() => document.body.textContent.includes('先关掉开着的窗口，再看这张单'));
    await page.evaluate(() => closeOrder());

    // 7. 过了午夜：明天的变成今天的。
    clock.now = at('2026-12-24T00:01');
    await page.clock.setFixedTime(new Date(clock.now));
    await page.evaluate(() => window.otsRefreshMacBar());
    assert.match((await bar()).tasksHead, /^今天 2 条 · 逾期 8 条$/);

    // 8. 设置：改了马上交，全关了就没有「留在菜单栏」。
    await page.evaluate(() => { setPage('settings'); document.querySelector('[data-settings-tab="mac-bar"]').click(); });
    const form = page.locator('#macBarForm');
    assert.match(await page.textContent('#macBarHotKeyNote'), /⌥⌘K/);
    const pick = value => page.evaluate(key => { const el = document.getElementById('macBarHotKey'); el.value = key; el.dispatchEvent(new Event('change', { bubbles:true })); }, value);
    await pick('alt+Space');
    assert.equal((await bar()).hotKey, 'alt+Space');
    await page.evaluate(() => window.otsHotKeyRefused(true));
    assert.match(await page.textContent('#macBarHotKeyNote'), /被别的软件占用/);
    await page.evaluate(() => window.otsHotKeyRefused(false));
    assert.match(await page.textContent('#macBarHotKeyNote'), /⌥空格/);
    await form.locator('[name="icon"]').click();
    const off = await bar();
    assert.deepEqual([off.icon, off.keepRunning, off.tasks], [false, true, undefined], 'without the icon nothing of the lists leaves the page');
    await pick('');
    assert.deepEqual([(await bar()).hotKey, (await bar()).keepRunning], ['', false], 'with both off a closed window quits');
    assert.equal(await form.locator('[name="stay"]').isDisabled(), true);
    await form.locator('[name="icon"]').click();
    await form.locator('[name="stay"]').click();
    assert.deepEqual([(await bar()).icon, (await bar()).keepRunning], [true, false]);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('ots-mac-bar-v1'))), { icon:true, hotKey:'', stay:false });

    // 9. 停在登录页：不列任何东西，也不能记。
    await page.evaluate(() => { showLoginGate({}, () => {}); syncMacBar(); });
    const locked = await bar();
    assert.deepEqual([locked.note, locked.tasks, locked.due], ['先打开 OTS 登录', undefined, undefined]);
    assert.deepEqual(await ask('otsSaveQuickTask', '买胶水'), { ok:false, text:'先打开 OTS 登录' });
    assert.deepEqual(errors, []);
    console.log('Mac bar passed: the menu\'s tasks, money and parcels match the page; a quick task is read and saved; ticking off and undoing; hidden amounts, login page and settings.');
  } finally { await lab.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
