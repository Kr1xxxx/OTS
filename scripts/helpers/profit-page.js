// 利润两个测试共用：真的页面，订单放在内存里的 /api/data、/api/save，费用和续费接真的存储模块（内存里的 SQLite）。
// 页面的时间停在 2026-12-26。数全是编的。
const { DatabaseSync } = require('node:sqlite');
const { createCostStore } = require('../../mac-app/cost-store');
const { createSubscriptionStore } = require('../../mac-app/subscription-store');
const { launchBrowser } = require('./board-page');
const { html } = require('./page-source');

const now = new Date('2026-12-26T10:00:00+08:00');
const orderBase = { currency:'USD', stage:'production', logisticsStatus:'未发货', logs:[], productType:'睫毛', paymentChannel:'Stripe', orderType:'定金订单', owner:'未分配', country:'🇺🇸 美国 United States', shipments:[], attachments:[], isDraft:false };
// 一张单：payments 写成 [到账日, 金额, 收款方式, 其他]，已收是它们加起来。
function order(id, fields = {}, payments = []) {
  const createdAt = fields.createdAt || '2026-11-20';
  const channel = fields.paymentChannel || orderBase.paymentChannel;
  const list = payments.map(([date, amount, via = channel, extra = {}], index) => ({ id:`${id}-p${index}`, date, amount, channel:via, note:'', ...extra }));
  return { ...orderBase, id, num:id.toUpperCase(), client:'Demo Buyer', createdAt, orderMonth:createdAt.slice(0, 7), updated:`${createdAt} 10:00`, amount:0, ...fields, paidAmount:Math.round(list.reduce((sum, item) => sum + item.amount, 0) * 100) / 100, ...(list.length ? { payments:list } : {}) };
}
// 画布上算到底的那张单。
const k10106 = order('k10106', { amount:1290, costGoods:3200, costFreight:260 }, [['2026-11-21', 200], ['2026-12-26', 1090]]);
const rates = { '2026-05':6.9, '2026-06':6.92, '2026-07':6.95, '2026-08':6.98, '2026-09':7, '2026-10':7.05, '2026-11':7.08, '2026-12':7.1 };

async function openProfit({ orders = [k10106], settings, ecbRates = [], costs = () => {}, subs = [], monthlyRates = rates, fail = {}, theme = 'light', width = 1440, height = 1000, deviceScaleFactor = 1, browser:given } = {}) {
  const browser = given || await launchBrowser();
  const costStore = createCostStore(new DatabaseSync(':memory:'));
  costs(costStore);
  const subStore = createSubscriptionStore(new DatabaseSync(':memory:'));
  subs.forEach(item => subStore.save({ id:'', note:'', currency:'CNY', cycleUnit:'month', cycleCount:1, category:'软件工具', color:'#5b8def', status:'active', endsOn:'', stopOn:'', priceChanges:[], paymentMethod:'', provider:'', autoRenew:true, ...item }));
  const context = await browser.newContext({ viewport:{ width, height }, timezoneId:'Asia/Shanghai', locale:'zh-CN', deviceScaleFactor });
  await context.addInitScript(value => {
    localStorage.setItem('trade-order-system-theme', value);
    localStorage.setItem('ots-greet-v1', '2026-12-26');
  }, theme);
  const page = await context.newPage();
  await page.clock.setFixedTime(now);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const store = { data:{ orders, customers:{}, trashOrders:[], deletedOrders:[], doneTasks:{}, demoCleared:true, demoCustomersCleared:true, exchangeSettings:{ monthlyRates, manualMonths:Object.fromEntries(Object.keys(monthlyRates).map(month => [month, true])) }, ...(settings ? { profitSettings:settings } : {}) }, revision:1, exported:[] };
  await page.route('**/*', async route => {
    const request = route.request();
    if (!/^https?:/.test(request.url())) return route.continue();
    const { pathname } = new URL(request.url());
    const body = () => request.postDataJSON();
    const answer = work => {
      try { return route.fulfill({ json:work() }); }
      catch (error) { return route.fulfill({ status:error.status || 500, json:{ ok:false, message:error.message } }); }
    };
    if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
    if (fail[pathname]) return route.fulfill({ status:500, json:{ ok:false, message:'读不出来' } });
    if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', data:store.data, revision:store.revision } });
    if (pathname === '/api/save') {
      store.data = body().state.data;
      store.revision += 1;
      return route.fulfill({ json:{ ok:true, revision:store.revision, backup:{ ok:true, skipped:true } } });
    }
    if (pathname === '/api/ecb-rates') return route.fulfill({ json:{ ok:true, rates:ecbRates } });
    if (pathname === '/api/export-file') { store.exported.push(body()); return route.fulfill({ json:{ ok:true, name:body().name } }); }
    if (pathname === '/api/costs') return answer(() => costStore.list());
    if (pathname === '/api/costs/month') return answer(() => costStore.setMonth(body()));
    if (pathname === '/api/subscriptions') return answer(() => subStore.list());
    if (pathname === '/api/subscriptions/save') return answer(() => subStore.save(body().item || body()));
    return route.fulfill({ json:{ ok:true } });
  });
  await page.goto('http://127.0.0.1:47999/trade-order-system.html#dashboard');
  await page.waitForFunction(() => window.pendingSaveStatus?.().loaded);
  if (ecbRates.length) await page.waitForFunction(count => ecbHistoricalRates.length === count, ecbRates.length);
  return { browser, context, page, store, errors, costStore, subStore };
}
module.exports = { openProfit, order, k10106, rates };
