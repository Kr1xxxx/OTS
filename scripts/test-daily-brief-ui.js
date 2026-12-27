#!/usr/bin/env node
// 每日简报在页面里的那一半（壳用假的 dailyBriefs 接住，飞书那份看交给 /api/daily-brief 的是什么）：
// - 五段：要收的钱、该跟进的、任务、在路上的货、要付的钱，和工作台上的规则、数字一致；以后几天按到那天算；
// - 交给壳的是接下来 7 天每天一条，过了点就从明天起，没变不重复交，改了就再交；全读出来以前不交；
// - 飞书默认不发、什么都不交；勾上以后说明群里看得到什么，刚勾的带 changed；
// - 设置里改了马上算数，时间写错放回原样；藏起金额只盖屏幕上的，发出去的照实写；
// - 点系统通知回到工作台；有窗口开着不盖住；五样都没有时也有一句话。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createCostStore } = require('../mac-app/cost-store');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { h } = require('./helpers/board-page');
const { myTasksPage } = require('./helpers/my-tasks-page');
const at = text => new Date(`${text}:00+08:00`).getTime();

const order = (id, client, extra) => ({
  id, num:`K${id}`, client, amount:1000, paidAmount:0, currency:'USD', stage:'balance', orderType:'定金订单', productType:'假发', paymentChannel:'PayPal', logisticsStatus:'未发货',
  createdAt:'2026-12-01', orderMonth:'2026-12', updated:'2026-12-23 09:00', logs:[], shipments:[], attachments:[], owner:'', country:'', note:'', ...extra
});
const orders = [
  order('1', 'Harbor Hair', { amount:2575, createdAt:'2026-09-14', orderMonth:'2026-09' }),
  order('2', 'Coral Lash', { amount:1900.5, createdAt:'2026-11-01', orderMonth:'2026-11' }),
  // 报价 2 天没动静：今天还不提醒，12-24 起该跟进。
  order('3', 'Sable Salon', { stage:'quote', updated:'2026-12-21 09:00' }),
  order('4', 'Indigo Beauty', { stage:'quote', updated:'2026-12-10 09:00' }),
  // 过了最晚发货日。
  order('5', 'Maple Salon', { stage:'production', latestShipDate:'2026-12-20', paidAmount:300 }),
  order('6', 'Velvet Wigs', { stage:'shipment', paidAmount:1000, logisticsStatus:'派送中', shipments:[{ trackingNumber:'1234567890', carrier:'DHL', status:'派送中', shippedAt:'2026-12-20', updated:'2026-12-23 08:00' }] }),
  order('7', 'Opal Beauty', { stage:'shipment', paidAmount:1000, logisticsStatus:'运输中', shipments:[{ trackingNumber:'2234567890', carrier:'DHL', status:'运输中', shippedAt:'2026-12-20', updated:'2026-12-23 08:00' }] })
];

(async () => {
  const lab = await myTasksPage({ now:at('2026-12-23T08:30') });
  const { page, store, clock, errors } = lab;
  try {
    const task = item => store.save({ task:item });
    task({ title:'和工厂对交期', dueOn:'2026-12-23', dueTime:'15:00' });
    task({ title:'发色卡', dueOn:'2026-12-23' });
    task({ title:'报税资料', dueOn:'2026-12-20' });
    task({ title:'拍样品图', dueOn:'2026-12-24' });
    const subs = createSubscriptionStore(new DatabaseSync(':memory:'));
    subs.save({ name:'网盘', amount:30, currency:'CNY', cycleUnit:'month', cycleCount:1, category:'软件', provider:'', color:'#2f6fde', startDate:'2026-01-23' });
    subs.save({ name:'云服务器', amount:175, currency:'CNY', cycleUnit:'month', cycleCount:1, category:'软件', provider:'', color:'#2f6fde', startDate:'2026-01-25' });
    const costs = createCostStore(new DatabaseSync(':memory:'));
    costs.save({ book:'company', item:{ kind:'salary', per:'month', name:'业务', amount:16000, startsOn:'2026-01-01', endsOn:'2026-12-31' } });
    let data = { orders, customers:{}, trashOrders:[], deletedOrders:[], doneTasks:{}, demoCleared:true, demoCustomersCleared:true };
    let releaseCosts;
    const costsHeld = new Promise(resolve => { releaseCosts = resolve; });
    const posts = [];
    const feishu = { configured:true };
    await page.route('**/api/data', route => route.fulfill({ json:{ app:'trade-order-system', revision:1, data } }));
    await page.route('**/api/subscriptions', route => route.fulfill({ json:{ ...subs.list(), usdCnyRate:7 } }));
    await page.route('**/api/costs', async route => { await costsHeld; await route.fulfill({ json:costs.list() }); });
    await page.route('**/api/feishu-settings', route => route.fulfill({ json:{ ok:true, configured:feishu.configured, state:feishu.configured ? 'configured' : 'missing', chatName:feishu.configured ? '编的群' : '', cli:{ found:true } } }));
    await page.route('**/api/daily-brief', route => {
      if (route.request().method() === 'POST') posts.push(route.request().postDataJSON());
      return route.fulfill({ json:{ ok:true, status:posts.at(-1)?.changed ? 'skipped' : '', at:'', error:'' } });
    });
    await page.addInitScript(() => {
      window.__briefs = [];
      window.webkit = { messageHandlers:{ dailyBriefs:{ postMessage:body => window.__briefs.push(JSON.parse(JSON.stringify(body.briefs))) } } };
      localStorage.setItem('ots-greet-v1', '2026-12-23');
    });
    await lab.open();
    const sent = () => page.evaluate(() => window.__briefs);
    const sync = () => page.evaluate(() => syncDailyBriefs());

    // 1. 费用还在读：不交，免得少写一样。
    await sync();
    assert.deepEqual(await sent(), []);
    releaseCosts();
    await page.waitForFunction(() => costState.loaded);
    await sync();
    const [first] = await sent();
    assert.deepEqual(first.map(item => item.at), ['23', '24', '25', '26', '27', '28', '29'].map(day => `2026-12-${day} 09:00`));
    assert.deepEqual(first[0], {
      id:'2026-12-23', at:'2026-12-23 09:00', title:'今天：要收 2 笔 $4,476，该跟进 2 件',
      sub:'任务 2 条，另有 1 条已过期 · 今天扣费 1 笔 ¥30 · 在路上 2 票，1 票派送中'
    });
    // 明天：昨天那单也该跟进了，今天没做的任务算过期；货走到哪里不猜。
    assert.deepEqual([first[1].title, first[1].sub], ['今天：要收 2 笔 $4,476，该跟进 3 件', '任务 1 条，另有 3 条已过期 · 在路上 2 票']);
    await sync();
    assert.equal((await sent()).length, 1, 'nothing changed, nothing sent');
    assert.equal(posts.length, 0, 'Feishu is off: the server hears nothing');

    // 2. 卡片上的五段。
    const today = await page.evaluate(() => dailyBrief(datePickerToday()));
    assert.equal(today.title, '今天要做的 · 12月23日 周三');
    assert.deepEqual(today.rows.map(row => [row.title, row.amount, row.lines]), [
      ['要收的钱 2 笔', '$4,476', ['Harbor Hair $2,575 USD · 下单 100 天', 'Coral Lash $1,900.5 USD · 下单 52 天']],
      ['该跟进 2 件', '', ['Maple Salon · 超过最晚发货日 3 天（2026-12-20）', 'Indigo Beauty · 假发订单 13 天没有新动态']],
      ['任务 2 条', '', ['15:00 和工厂对交期', '发色卡', '另有 1 条已过期']],
      ['在路上 2 票', '', ['Velvet Wigs 的 DHL 派送中']],
      ['要付的钱 3 笔', '30 天内 ¥16,205', ['今天 网盘 ¥30', '12-25 云服务器 ¥175', '这个月 每月固定开支 ¥16,000']]
    ]);
    // 和工作台同一批：今天的待办里不是收款的那些。
    assert.equal(await page.evaluate(() => todayTaskItems(buildTaskItems({ perOrder:true })).filter(item => item.type !== 'payment').length), 2);
    assert.equal(await page.evaluate(() => { dailyBrief('2026-12-29'); return daysUntil('2026-12-23'); }), 0, 'the rules are back to today afterwards');

    // 3. 有变动就再交：收齐一单。
    await page.evaluate(() => { const item = state.orders.find(entry => entry.id === '2'); item.paidAmount = item.amount; render(); });
    await sync();
    assert.match((await sent()).at(-1)[0].title, /^今天：要收 1 笔 \$2,575/);

    // 4. 过了点：从明天起，还是七天。
    clock.now = at('2026-12-23T09:01');
    await page.clock.setFixedTime(new Date(clock.now));
    await sync();
    assert.deepEqual([(await sent()).at(-1)[0].id, (await sent()).at(-1).length], ['2026-12-24', 7]);

    // 5. 设置：下一条什么时候、今天这条的样子；藏起金额只盖屏幕。
    await page.evaluate(() => { setPage('settings'); document.querySelector('[data-settings-tab="daily-brief"]').click(); });
    const next = () => page.locator('#dailyBriefNext').innerText();
    await h.endsOn(next, '下一条：明天 09:00');
    const feishuNote = page.locator('#dailyBriefFeishu');
    await h.endsOn(async () => /发到「编的群」，群里的人都看得到/.test(await feishuNote.innerText()), true);
    const preview = page.locator('#dailyBriefPreview');
    assert.match(await preview.innerText(), /Harbor Hair \$2,575 USD/);
    await page.evaluate(() => { amountsHidden = true; renderDailyBriefSettings(); });
    assert.doesNotMatch(await preview.innerText(), /[$¥]\s?\d/);
    await page.evaluate(() => { amountsHidden = false; });
    const lists = (await sent()).length;
    await page.evaluate(() => { amountsHidden = true; syncDailyBriefs(); amountsHidden = false; });
    assert.equal((await sent()).length, lists, 'hidden amounts change nothing that goes out');

    // 6. 时间：写错放回原样；改到晚一点，今天还有一条。
    const time = page.locator('#dailyBriefTime');
    await time.fill('早点');
    await time.press('Enter');
    await h.waitToast(page, '时间没认出来，写成 9:00 这样');
    assert.equal(await time.inputValue(), '09:00');
    await time.fill('9:30');
    await time.press('Enter');
    await h.endsOn(next, '下一条：今天 09:30');
    assert.equal((await sent()).at(-1)[0].at, '2026-12-23 09:30');
    assert.equal(posts.length, 0);

    // 7. 飞书：勾上才交，带着「刚改的」；关掉说一声。
    const toggle = name => page.locator(`#dailyBriefForm [name="${name}"]`).click();
    await toggle('feishu');
    await h.endsOn(() => posts.length, 1);
    assert.deepEqual([posts[0].on, posts[0].time, posts[0].changed, posts[0].briefs.length], [true, '09:30', true, 8]);
    assert.deepEqual(posts[0].briefs[0].rows[0], { icon:'💵', title:'要收的钱 1 笔', amount:'$2,575', lines:['Harbor Hair $2,575 USD · 下单 100 天'] });
    await h.endsOn(async () => /^从明天开始发/.test(await feishuNote.innerText()), true);
    await sync();
    assert.equal(posts.length, 1);
    await toggle('feishu');
    await h.endsOn(() => posts.length, 2);
    assert.equal(posts[1].on, false);
    feishu.configured = false;
    await page.evaluate(() => openDailyBriefSettings());
    await h.endsOn(async () => /还没配置飞书/.test(await feishuNote.innerText()), true);

    // 8. 都不勾：写明不会发，排好的也撤掉。整个关掉也一样；记在本机，重新打开还是关着的。
    await toggle('system');
    await h.endsOn(next, '下面两个都没勾，不会发');
    assert.deepEqual((await sent()).at(-1), []);
    await toggle('system');
    await toggle('on');
    await h.endsOn(next, '已关闭');
    assert.deepEqual((await sent()).at(-1), []);
    assert.equal(await page.locator('#dailyBriefTime').isDisabled(), true);
    assert.deepEqual(await page.evaluate(() => dailyBriefPrefs()), { on:false, time:'09:30', system:true, feishu:false });
    assert.equal(await page.evaluate(() => serverPrefKeys.has(dailyBriefKey)), true);

    // 9. 点了系统通知：回到工作台；有窗口开着就先不动它。
    await page.evaluate(() => window.otsOpenDailyBrief('2026-12-23'));
    assert.equal(await page.evaluate(() => document.getElementById('page-dashboard').classList.contains('active')), true);
    await page.evaluate(() => { setPage('order-list'); document.getElementById('topNewCustomerBtn').click(); });
    await page.waitForSelector('.modal-backdrop.open');
    await page.evaluate(() => window.otsOpenDailyBrief('2026-12-23'));
    assert.equal(await page.evaluate(() => document.getElementById('page-order-list').classList.contains('active')), true);

    // 10. 每天都扣的那项：「今天扣费」只算今天这一次，三十天的合计写明是几次。
    subs.save({ name:'广告', amount:100, currency:'CNY', cycleUnit:'day', cycleCount:1, category:'软件', provider:'', color:'#2f6fde', startDate:'2026-01-23' });
    await page.evaluate(data => applySubscriptionData(data), { ...subs.list(), usdCnyRate:7 });
    const withDaily = await page.evaluate(() => dailyBrief('2026-12-23'));
    assert.match(withDaily.sub, /今天扣费 2 笔 ¥130 ·/);
    assert.ok(withDaily.rows.at(-1).lines.includes('今天起 30 次 广告 ¥3,000'), withDaily.rows.at(-1).lines.join(' / '));

    // 11. 数据还没读完就勾了飞书：读完交的时候还带着「刚改的」，不当场发。
    await page.evaluate(() => { safeStorage.setItem(dailyBriefKey, JSON.stringify({ feishu:true })); costState.loaded = false; costState.loading = true; syncDailyBriefs({ changed:true }); });
    const before = posts.length;
    await page.evaluate(() => { costState.loaded = true; costState.loading = false; syncDailyBriefs(); });
    await h.endsOn(() => posts.length, before + 1);
    assert.deepEqual([posts.at(-1).on, posts.at(-1).changed], [true, true]);

    // 12. 什么都没有的一天。
    assert.deepEqual(await page.evaluate(() => {
      state.orders = [];
      myTaskState.tasks = [];
      subscriptionState.items = [];
      costState.items = [];
      const { head, sub, rows } = dailyBrief('2026-12-24');
      return [head, sub, rows.map(row => row.title)];
    }), ['今天：没有要收、要跟、要付的', '', ['今天没有要收、要跟、要付的']]);
    assert.deepEqual(errors, []);
    console.log('Daily brief UI test passed.');
  } finally {
    await lab.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
