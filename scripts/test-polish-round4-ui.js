#!/usr/bin/env node
// 第四轮打磨，真实页面，一处一段：
// 1. 客户「客户动态」和订单「记录」是同一种时间线：按天分组，不是今年的写年份；整行点开订单；「收款」能筛出收款记录；
// 2. 同时有几条提示、其中一条是失败时，全部摊开，失败那条不会压在后来的成功提示底下；
// 3. 日历翻月只动格子里的内容，外面的卡片不跟着变淡再出来（以前整块闪一下）；
// 4. 新建客户：名称还空着时「基本资料」不打勾，默认带出来的国家不算填了；
// 5. 物流没填单号时「批量查询」是淡的，点了光标进输入框；填了就恢复；
// 6. 看板右键菜单：推进是箭头，「按住删除」的图标和上面几行对齐；
// 7. 小窗口里待办的「下单几天」「订单号」看得全。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, h, base, day } = require('./helpers/board-page');

const year = new Date().getFullYear();
const orders = [
  { ...base, id:'a1', num:'P4001', client:'Round Four Lash', stage:'production', amount:615, paidAmount:200, depositAmount:200, orderType:'定金订单', updated:`${day(2)} 16:40`,
    logs:[{ time:`${day(2)} 16:40`, text:'已收 $0 → $200' }, { time:`${day(1)} 09:12`, text:'客户说下周再定颜色' }, { time:`${year - 1}-11-02 08:05`, text:'新建订单' }] },
  { ...base, id:'a2', num:'P4002', client:'A Rather Long Client Name For Lashes', stage:'balance', amount:4000, paidAmount:1424, depositAmount:1424, orderType:'定金订单', createdAt:`${year - 1}-09-14`, updated:`${year - 1}-09-14 10:00` }
];
const customers = { 'Round Four Lash':{ client:'Round Four Lash', level:'A级钻石客户' } };
const paidDot = (page, root) => page.locator(`${root} .roadmap-event`, { hasText:'已收 $0 → $200' }).locator('.roadmap-dot').evaluate(dot => getComputedStyle(dot).backgroundColor);
const events = (page, root) => page.locator(`${root} .roadmap-event`).evaluateAll(rows => rows.map(row => row.querySelector('.roadmap-title').textContent.trim()));

(async () => {
  const browser = await launchBrowser();
  try {
    const { page, errors, dialogs } = await openBoard(browser, { orders, customers }, { width:1333, height:828 });

    // ---- 7 ----
    const todo = page.locator('#taskList .task[data-task-id="payment-a2"]');
    await todo.scrollIntoViewIfNeeded();
    const seen = await todo.locator('.task-sub').evaluate(el => {
      // 放不下的整项会折到被裁掉的下一行：订单号这一项要在看得见的第一行里。
      const bit = [...el.querySelectorAll('.meta-bit')].find(child => child.textContent.includes('P4002')).getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return { text:el.textContent, right:bit.right, edge:box.right, bottom:bit.bottom, floor:box.bottom + 2 };
    });
    assert.match(seen.text, /^待收款 \$2,576 USD · 下单 \d+ 天 · P4002 · 待发货/);
    assert.ok(seen.right <= seen.edge && seen.bottom <= seen.floor, `订单号没有被截掉：${JSON.stringify(seen)}`);
    assert.equal(await todo.locator('[data-task-action="open"]').innerText(), '打开');

    // ---- 6 ----
    await page.locator('#pipeline .board-card[data-id="a1"]').click({ button:'right' });
    const menu = page.locator('.board-menu');
    await menu.waitFor();
    await h.settle(page, '.board-menu');
    assert.equal(await menu.locator('[data-board-menu="advance"] use').getAttribute('href'), '#i-arrow');
    const lefts = await menu.locator('button').evaluateAll(buttons => buttons.map(button => Math.round(button.querySelector('.ui-icon').getBoundingClientRect().left)));
    assert.equal(new Set(lefts).size, 1, `菜单图标一条竖线：${lefts}`);
    await page.keyboard.press('Escape');

    // ---- 1 ----
    await page.evaluate(() => openOrderDetail('a1', { tab:'records' }));
    await page.waitForSelector('#orderDetailDrawer.open .roadmap-event');
    assert.deepEqual(await events(page, '#orderDetailBody'), ['已收 $0 → $200', '客户说下周再定颜色', '新建订单']);
    assert.match(await page.locator('#orderDetailBody .detail-timeline').innerText(), new RegExp(`${year - 1}年11月2日`));
    const paidColor = await paidDot(page, '#orderDetailBody');
    await page.evaluate(() => closeOrderDetail());
    await page.evaluate(() => openCustomerModal('Round Four Lash'));
    await page.locator('#customerModal').getByText('客户动态', { exact:true }).click();
    await page.waitForSelector('#customerModal .roadmap-event');
    await page.locator('#customerModal').getByRole('button', { name:'收款', exact:true }).click();
    await page.waitForFunction(() => [...document.querySelectorAll('#customerModal .roadmap-event')].length === 1);
    assert.deepEqual(await events(page, '#customerModal'), ['已收 $0 → $200']);
    assert.equal(await paidDot(page, '#customerModal'), paidColor, '同一条收款记录，两处的圆点一个颜色');
    // 一条记录同时写着阶段和收款也算收款；只改收款方式的不算收过钱，照样一笔收款写一条。
    const paidTypes = await page.evaluate(() => ['收齐全款：已收 $0 → $615，阶段从 报价 进入生产中', '保存订单更新：阶段：报价 → 生产中；已收：- → 200', '订单阶段从 报价 调整为 生产中，定金按预付 $200 记为已收', '订单阶段从 报价 调整为 生产中', '待办已处理：收款（已催款）· 待收款 $415'].map(orderLogType));
    assert.deepEqual(paidTypes, ['payment', 'payment', 'payment', 'order', 'follow']);
    assert.deepEqual(await page.evaluate(() => orderRoadmapEvents({ ...state.orders.find(order => order.id === 'a1'), logs:[{ time:'2026-01-02 10:00', text:'保存订单更新：收款方式：PayPal → Stripe' }] }).filter(event => event.title === '收款').map(event => event.meta)), ['以前的已收 $200 USD · PayPal']);
    // 拖着选字松手不打开订单。
    const words = await page.locator('#customerModal .roadmap-event .roadmap-title').boundingBox();
    await page.mouse.move(words.x + 2, words.y + 10);
    await page.mouse.down();
    await page.mouse.move(words.x + 70, words.y + 10, { steps:6 });
    await page.mouse.up();
    assert.ok(await page.evaluate(() => String(getSelection())), '选得中字');
    assert.equal(await page.locator('#orderDetailDrawer.open').count(), 0);
    await page.evaluate(() => getSelection().removeAllRanges());
    // 点文字（不是右边的小按钮）也打开订单。
    await page.locator('#customerModal .roadmap-event .roadmap-title').click();
    await page.waitForSelector('#orderDetailDrawer.open');
    await page.evaluate(() => { closeOrderDetail(); document.getElementById('closeCustomerModalBtn').click(); });
    await page.waitForFunction(() => !document.querySelector('#customerModal.open, #orderDetailDrawer.open'));

    // ---- 4 ----
    await page.locator('#topNewCustomerBtn').click();
    await page.waitForSelector('#customerModal.open .mnav [data-jump="1"]');
    const basic = page.locator('#customerModal .mnav [data-jump="1"]');
    const filled = () => page.locator('#customerModal .mnav-foot b').innerText();
    assert.ok(await page.locator('#customerForm input[name="country"]').inputValue(), '国家默认带出来');
    assert.deepEqual([await basic.evaluate(el => el.classList.contains('done')), await filled()], [false, '0']);
    await page.locator('#customerForm input[name="name"]').fill('Brand New Buyer');
    await page.waitForFunction(() => document.querySelector('#customerModal .mnav [data-jump="1"]').classList.contains('done'));
    assert.equal(await filled(), '2');
    await page.locator('#customerForm input[name="name"]').fill('');
    await page.waitForFunction(() => !document.querySelector('#customerModal .mnav [data-jump="1"]').classList.contains('done'));
    await page.locator('#closeCustomerModalBtn').click();
    await page.waitForFunction(() => !document.querySelector('#customerModal.open'));

    // ---- 5 ----
    await page.evaluate(() => setPage('logistics'));
    const lookup = page.locator('#trackingLookupBtn');
    const opacity = value => page.waitForFunction(want => getComputedStyle(document.getElementById('trackingLookupBtn')).opacity === want, value);
    await opacity('0.5');
    await lookup.click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'trackingLookupInput');
    await page.keyboard.type('1234567890');
    await opacity('1');

    // ---- 3 ----
    await page.evaluate(() => setPage('calendar'));
    await page.waitForSelector('#calendarGrid .calendar-day');
    await h.settle(page, '#page-calendar');
    // From January to February 2026: that grid has days of the months around it. One that starts on a Monday and ends on a
    // Sunday, such as February 2027, has none.
    await page.evaluate(() => { activeCalendarMonth = '2026-01'; renderCalendarPage(); });
    await h.settle(page, '#page-calendar');
    const moving = await page.evaluate(() => {
      document.getElementById('calendarNextBtn').click();
      const grid = document.getElementById('calendarGrid');
      const targets = document.getAnimations().filter(a => a.playState === 'running').map(a => a.effect?.target).filter(el => el && document.getElementById('page-calendar').contains(el));
      // 上月底、下月初的格子是半透明的：动到最后就是这个样子，不先变实再跳回去。
      // 动作只有 0.3 秒，和翻月放在同一次里量，机器慢的时候才不会量之前就动完了。
      const cell = grid.querySelector('.calendar-day.muted .calendar-events');
      const [turn] = cell.getAnimations();
      turn.pause();
      turn.currentTime = 299.9;
      const end = Number(getComputedStyle(cell).opacity);
      turn.finish();
      const muted = Math.abs(end - Number(getComputedStyle(cell).opacity));
      return { muted, inside:targets.filter(el => grid.contains(el) && el !== grid).length, around:targets.filter(el => el.contains(grid)).map(el => el.id || el.className) };
    });
    assert.ok(moving.inside > 0, '翻月时格子里的内容有动作');
    assert.deepEqual(moving.around, [], '格子外面的卡片不动');
    assert.ok(moving.muted < .02, `翻月动完不跳：差 ${moving.muted}`);

    // ---- 2 ----
    await h.clearToasts(page);
    await page.evaluate(() => { uiToast('没有保存成功', { tone:'error', desc:'网络断了，正在重试' }); uiToast('已推进到待发货', { undo:() => {} }); });
    await h.settle(page, '#toast');
    const boxes = await page.locator('#toast .toast-item').evaluateAll(items => items.map(item => ({ text:item.innerText, top:item.getBoundingClientRect().top, bottom:item.getBoundingClientRect().bottom, opacity:getComputedStyle(item.querySelector(':scope > *')).opacity })));
    const failed = boxes.find(box => box.text.includes('没有保存成功'));
    const done = boxes.find(box => box.text.includes('已推进到待发货'));
    assert.ok(failed.bottom <= done.top || done.bottom <= failed.top, `两条不重叠：${JSON.stringify(boxes)}`);
    assert.equal(failed.opacity, '1');

    assert.deepEqual(dialogs, []);
    assert.deepEqual(errors, []);
    console.log('Polish round 4 UI passed: one timeline for customers and orders, error toast stays in view, month turn moves only the cells, new customer step, empty lookup, board menu icons, to-do line at the smallest window.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
