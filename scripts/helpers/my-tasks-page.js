// 任务页的界面测试共用：真的存储模块（内存里的 SQLite）接住 /api/my-tasks 下面的每个接口，页面看到的就是服务端会回的。
// 页面的时区是 Asia/Shanghai，存储模块按本机日期算「今天」，所以这个进程也用同一个时区。
process.env.TZ = 'Asia/Shanghai';
const { DatabaseSync } = require('node:sqlite');
const { createMyTaskStore } = require('../../mac-app/my-task-store');
const { launchBrowser, html } = require('./board-page');

// 接口路径（/api/my-tasks/ 后面的部分）对存储模块的方法。
const actions = { save:'save', move:'move', delete:'remove', reschedule:'reschedule', 'columns/save':'saveColumn', 'columns/delete':'removeColumn', 'categories/rename':'renameCategory' };
const url = 'http://127.0.0.1:47999/trade-order-system.html';

// clock.now 是页面和存储共用的钟（毫秒），测试可以改；state.broken 为 true 时每个接口都回 500。
// 返回的 page 还没打开：先用 store 放好数据，再 await open()。
async function myTasksPage({ now, viewport = { width:1440, height:1000 } }) {
  const clock = { now };
  const store = createMyTaskStore(new DatabaseSync(':memory:'), { now:() => clock.now });
  const state = { broken:false };
  const writes = [];
  const errors = [];
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => { errors.push(`system dialog: ${dialog.message()}`); dialog.dismiss().catch(() => {}); });
  await page.route('**/*', async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
    if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
    if (pathname === '/api/my-tasks' || pathname.startsWith('/api/my-tasks/')) {
      if (state.broken) return route.fulfill({ status:500, json:{ ok:false, message:'磁盘忙' } });
      const action = pathname.slice('/api/my-tasks/'.length);
      try {
        if (!action) return route.fulfill({ json:store.list() });
        if (!actions[action]) return route.fulfill({ status:404, json:{ ok:false, message:'没有这个接口' } });
        const body = request.postDataJSON();
        writes.push({ action, ...body });
        return route.fulfill({ json:store[actions[action]](body) });
      } catch (error) {
        return route.fulfill({ status:error.status || 500, json:{ ...error.publicDetails, ok:false, message:error.message } });
      }
    }
    return route.fulfill({ json:{ ok:true } });
  });
  // 打开页面（钟先定住），等任务读出来。view：先把「清单 / 看板 / 日历」的偏好放好。
  async function open({ view = '' } = {}) {
    await page.clock.setFixedTime(new Date(clock.now));
    if (view) await page.addInitScript(value => localStorage.setItem('ots-my-tasks-view-v1', value), view);
    await page.goto(url);
    await page.waitForFunction(() => window.pendingSaveStatus?.().loaded && myTaskState.loaded);
    await page.evaluate(() => setPage('my-tasks'));
  }
  const close = async () => { await context.close(); await browser.close(); };
  return { browser, context, page, store, clock, state, writes, errors, url, open, close };
}

module.exports = { myTasksPage };
