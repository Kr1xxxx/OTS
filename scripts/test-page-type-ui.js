#!/usr/bin/env node
// 各页顶部的字只有四种（用户 2026-12-24 选定）：页名、大数字卡、区块标题、年月，字体、字号、粗细、字距每一页都一样。
// 1. Day to Day：数字 Geist 32 / 700，标签 13 / 600，说明 12 / 500，区块标题 18 / 700，年月 20 / 700。
// 2. 原来的样子：字体一样，字号粗细用那套样式自己的（数字 28 / 600，标题和年月 600）。
// 3. 原来的样子里紫色的第一张卡，标签和说明还是浅色字，不会被刷成灰色。Day to Day 里每一页的数字卡都是同一张玻璃卡，没有紫色的。
// 4. Day to Day 里每张数字卡的标题前有一个贴纸，不算进标题文字；原来的样子里没有。
// 5. 页顶那一排的搜索框、下拉、按钮都是 36 高、13 号字（紫色的主按钮 14 号字）。
// 6. 窗口最小、金额到七八位数时，数字按卡宽缩小，不出卡、不换行。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createCostStore } = require('../mac-app/cost-store');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { launchBrowser, openBoard, h, base, day } = require('./helpers/board-page');

const pages = ['dashboard', 'calendar', 'customers', 'logistics', 'amount', 'analysis', 'targets', 'profit', 'platform', 'company', 'subscriptions', 'subs-calendar', 'subs-analysis', 'settings']; // 搜索结果页的区块标题只给读屏软件听
const groups = {
  // 没设目标时「设目标」是一个动作，不是数字，字小一号。
  number:'.stats :is(.stat:not(#targetStat), #targetStat.has-goal) .stat-value, .report-value, .customer-summary-item strong, .logistics-kpi strong, .cost-stat > b, .arc-metric-v, .subs-month-big b, .subs-cal-tot',
  label:'.stats .stat-label, .report-label, .customer-summary-item > span, .logistics-kpi > span, .cost-stat > span, .arc-metric-top > span',
  sub:'.stats .stat-sub, .report-sub, .customer-summary-item > small, .logistics-kpi > small, .cost-stat > small, .arc-metric p',
  title:'.section-title, .side-chart-title, .amount-table-title, .order-list-title, .subs-panel h3',
  month:'.calendar-month-title, .cost-year-title, .subs-cal-head h2',
  page:'.page-title'
};
// 每一页至少要有这些，免得选择器失效时什么都没量也算过。
const numbers = { dashboard:4, customers:5, logistics:4, amount:5, analysis:3, platform:4, company:4, subscriptions:1, 'subs-calendar':1, 'subs-analysis':4 };
const months = ['calendar', 'platform', 'company', 'subs-calendar'];
const titles = ['dashboard', 'calendar', 'logistics', 'amount', 'analysis', 'targets', 'profit', 'platform', 'company', 'subs-calendar', 'subs-analysis', 'settings']; // 搜索结果页的区块标题只给读屏软件听

// 每一页页顶那一排里看得见边框的那一层（下拉是外面的胶囊，不是里面的按钮）。
const controls = {
  'order-list':['#orderListSearch', '.order-list-primary-filters > .app-select', '.order-list-more > summary', '#orderListResetBtn', '#orderListExportBtn'],
  'my-tasks':['#myTaskSearch'],
  customers:['.customer-toolbar .search', '.customer-toolbar .app-select'],
  logistics:['.logistics-filters .app-select', '.price-history-tools .search', '.price-history-tools .app-select'],
  amount:['.amount-filter-row .app-select'],
  analysis:['#businessPrevBtn', '.business-month-nav .app-select', '#businessNextBtn', '#businessCurrentBtn'],
  subscriptions:['#subsSearch'],
  'subs-history':['#subsHistorySearch']
};
const primary = { logistics:'#trackingLookupBtn', targets:'#saveTargetBtn' };
// 「保存目标」和旁边两个输入框排在一行，跟输入框一样高。
const primaryHeight = { targets:42 };

const order = (id, amount) => ({ ...base, id, num:id.toUpperCase(), client:`Type ${id}`, amount, paidAmount:0, stage:'production', createdAt:day(1) });

async function open(browser, amount, width) {
  const opened = await openBoard(browser, { orders:[order('t1', amount), order('t2', amount)] }, { width, height:800, port:47984 });
  const costs = createCostStore(new DatabaseSync(':memory:'));
  const year = new Date().getFullYear();
  costs.save({ book:'platform', item:{ kind:'base', name:'出口通', amount, startsOn:`${year}-01-01`, endsOn:`${year}-12-31` } });
  costs.save({ book:'company', item:{ kind:'rent', per:'total', name:'办公室', amount, startsOn:`${year}-01-01`, endsOn:`${year}-12-31` } });
  const subs = createSubscriptionStore(new DatabaseSync(':memory:'));
  subs.save({ name:'Chat Helper', note:'', amount:20, currency:'USD', cycleMonths:1, startDate:day(1), category:'AI', color:'#5b3cc4' });
  await opened.page.route('**/api/costs', route => route.fulfill({ json:costs.list() }));
  await opened.page.route('**/api/subscriptions', route => route.fulfill({ json:subs.list() }));
  await opened.page.reload();
  await opened.page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
  return opened;
}

async function measure(page, name) {
  await page.evaluate(name => setPage(name), name);
  const wanted = numbers[name] || 0;
  await page.waitForFunction(([selector, wanted]) => [...document.querySelectorAll(selector)].filter(el => el.getClientRects().length).length >= wanted, [groups.number, wanted]);
  await h.quiet(page);
  return page.evaluate(groups => Object.fromEntries(Object.entries(groups).map(([group, selector]) => [group,
    [...document.querySelectorAll(selector)].filter(el => el.getClientRects().length && !el.classList.contains('visually-hidden')).map(el => {
      const style = getComputedStyle(el);
      const size = parseFloat(style.fontSize);
      const card = el.closest('.stat, .report-stat, .customer-summary-item, .logistics-kpi, .cost-stat, .arc-metric');
      const text = document.createRange();
      text.selectNodeContents(el);
      return {
        text:el.textContent.trim().slice(0, 20), size, color:style.color,
        look:`${style.fontFamily.split(',')[0].replace(/"/g, '')} ${size}/${style.fontWeight} ${(parseFloat(style.letterSpacing) / size || 0).toFixed(3)}`,
        card:card ? (({ borderTopLeftRadius, borderTopColor, backgroundImage, boxShadow }) => ({ borderTopLeftRadius, borderTopColor, backgroundImage, boxShadow }))(getComputedStyle(card)) : null,
        circle:card ? getComputedStyle(card, '::after').content : 'none',
        sticker:getComputedStyle(el, '::before').content,
        lines:Math.round(el.getBoundingClientRect().height / parseFloat(style.lineHeight)),
        over:card ? text.getBoundingClientRect().right - (card.getBoundingClientRect().right - parseFloat(getComputedStyle(card).paddingRight)) : 0
      };
    })])), groups);
}

(async () => {
  const browser = await launchBrowser();
  try {
    // 1、2、3、4：宽窗口，两套样式。
    let glass = null;
    const wide = await open(browser, 7500, 1600);
    for (const [skin, want] of Object.entries({
      day:{ number:'Geist 32/700 -0.025', label:'13/600', sub:'12/500', title:'Geist 18/700 -0.010', month:'Geist 20/700 -0.020' },
      classic:{ number:'Geist 28/600 -0.025', label:'13/400', sub:'12/400', title:'Geist 18/600 -0.010', month:'Geist 20/600 -0.020' }
    })) {
      await wide.page.evaluate(skin => { setPage('settings'); uiSettingsTab('appearance'); document.querySelector(`[data-skin-choice="${skin}"]`).click(); }, skin);
      for (const name of pages) {
        const found = await measure(wide.page, name);
        const where = `${skin} / ${name}`;
        if (numbers[name]) assert.equal(found.number.length, numbers[name], `${where}: number cards`);
        if (months.includes(name)) assert.equal(found.month.length, 1, `${where}: the month or year title`);
        if (titles.includes(name)) assert.ok(found.title.length, `${where}: section titles`);
        for (const group of ['number', 'title', 'month']) found[group].forEach(item => assert.equal(item.look, want[group], `${where}: ${group}「${item.text}」`));
        for (const group of ['label', 'sub']) found[group].forEach(item => assert.equal(item.look.split(' ')[1], want[group], `${where}: ${group}「${item.text}」`));
        found.page.forEach(item => assert.match(item.look, /^Geist 22\//, `${where}: page title`));
        // 工作台和续费列表的大数字卡贴纸另有写法，这里看其余各页。
        if (numbers[name] && !['dashboard', 'subscriptions', 'subs-calendar'].includes(name)) found.label.forEach(item => {
          if (skin === 'day') assert.match(item.sticker, /\p{Extended_Pictographic}/u, `${where}: sticker before「${item.text}」`);
          else assert.equal(item.sticker, 'none', `${where}: no sticker before「${item.text}」`);
          assert.doesNotMatch(item.text, /\p{Extended_Pictographic}/u, `${where}: the sticker is not part of「${item.text}」`);
        });
        if (skin === 'day') {
          if (name === 'dashboard') glass = found.number[0].card;
          found.number.filter(item => item.card && name !== 'dashboard').forEach(item => {
            assert.deepEqual(item.card, glass, `${where}:「${item.text}」 sits on the same glass card as on the dashboard`);
            assert.equal(item.circle, 'none', `${where}:「${item.text}」 has no circle behind it`);
          });
          if (['logistics', 'amount'].includes(name)) for (const group of ['number', 'label', 'sub']) assert.equal(found[group][0].color, found[group][1].color, `${where}: ${group} of the first card is as dark as on the others`);
        } else if (['logistics', 'amount'].includes(name)) for (const group of ['label', 'sub']) {
          assert.match(found[group][0].color, /0\.78\)$/, `${where}: light ${group} on the purple first card`);
          assert.doesNotMatch(found[group][1].color, /0\.78\)$/, `${where}: grey ${group} on the other cards`);
        }
      }
    }
    // 5：字号看真正显示文字的那一层（搜索框里的输入框、下拉里的按钮）。
    for (const [name, selectors] of [...Object.entries(controls), ...Object.entries(primary).map(([name, selector]) => [name, [selector]])]) {
      await wide.page.evaluate(name => setPage(name), name);
      // 没有筛选条件时「重置筛选」不出来；这里只量它的大小。
      if (name === 'order-list') await wide.page.evaluate(() => { document.getElementById('orderListResetBtn').hidden = false; });
      await wide.page.waitForFunction(([name, selectors]) => selectors.every(selector => document.querySelector(`#page-${name} ${selector}`)?.getClientRects().length), [name, selectors]);
      const sizes = await wide.page.evaluate(([name, selectors]) => selectors.flatMap(selector => [...document.querySelectorAll(`#page-${name} ${selector}`)].filter(el => el.getClientRects().length).map(el => {
        const inner = el.querySelector('input, .app-select-button') || el;
        // 翻月的箭头里只有图标，没有字可量。
        return [selector, el.offsetHeight, inner.matches('input') || inner.textContent.trim() ? getComputedStyle(inner).fontSize : '13px'];
      })), [name, selectors]);
      sizes.forEach(([selector, height, font]) => assert.deepEqual([height, font], [selector === primary[name] && primaryHeight[name] || 36, selector === primary[name] ? '14px' : '13px'], `${name} ${selector}`));
    }
    assert.deepEqual(wide.errors, []);
    await wide.context.close();

    // 6：最小窗口，大金额。
    const small = await open(browser, 4860000, 1222);
    for (const name of Object.keys(numbers)) {
      const found = await measure(small.page, name);
      found.number.forEach(item => {
        assert.ok(item.over <= 0.5, `${name}「${item.text}」 leaves its card by ${item.over.toFixed(1)} px`);
        assert.equal(item.lines, 1, `${name}「${item.text}」 stays on one line`);
      });
    }
    assert.deepEqual(small.errors, []);
    await small.context.close();
    console.log('Page type test passed.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
