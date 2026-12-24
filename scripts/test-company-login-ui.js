#!/usr/bin/env node
// 登录页（公司邮箱，验证码由来财发）：真服务端打开要登录，来财换成本机回环上的假设备接口。
// 查：打开先只见登录页、邮箱已填好、后面的界面点不到，登录页上没有别的数据请求；发码 → 填满 6 位自动登录 →
// 读库、画出工作台；设置 › 数据管理里写着登录的邮箱；「退出登录」确认后回到登录页。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');
const { freePortSync } = require('./helpers/free-port');
const { h } = require('./helpers/board-page');

const root = path.resolve(__dirname, '..');
const allowed = 'info@example.com';
const goodCode = '246802';

function startLaicai() {
  const asked = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const name = req.url.replace(/^\/api\/device\//, '');
      asked.push(name);
      const body = raw ? JSON.parse(raw) : {};
      const reply = (status, data) => { res.writeHead(status, { 'Content-Type':'application/json' }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data)); };
      if (name === 'code') return reply(200, { ok:true, resend_after_s:60 });
      if (name === 'login') return body.code === goodCode
        ? reply(200, { device_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', token:'L'.repeat(43), user:{ name:'Kris' } })
        : reply(400, { ok:false, error:'bad_code' });
      if (name === 'logout') return reply(200, { ok:true });
      return reply(200, {});
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, asked, url:`http://127.0.0.1:${server.address().port}/api/device/` })));
}

(async () => {
  const laicai = await startLaicai();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-login-ui-'));
  const port = freePortSync();
  const token = `login-ui-${process.pid}`;
  const server = spawn(process.execPath, [path.join(root, 'mac-app', 'server.js')], {
    env:{ ...process.env, TRADE_APP_PORT:String(port), TRADE_APP_DATA_DIR:dataDir, TRADE_API_TOKEN:token, TRADE_APP_NO_OPEN:'1', TRADE_LOGIN_REQUIRED:'1', TRADE_LAICAI_URL:laicai.url, TRADE_LOGIN_ALLOWED_EMAILS:allowed },
    stdio:'ignore'
  });
  let browser;
  try {
    const url = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 200 && !ready; i++) {
      try { ready = (await fetch(`${url}/api/health`)).ok; } catch (_) { await new Promise(r => setTimeout(r, 50)); }
    }
    assert.ok(ready, 'server starts');
    browser = await chromium.launch({ headless:true });
    const page = await browser.newPage({ viewport:{ width:1440, height:900 }, locale:'zh-CN' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const apiCalls = [];
    page.on('request', request => {
      const pathname = new URL(request.url()).pathname;
      if (pathname.startsWith('/api/')) apiCalls.push(pathname);
    });
    await page.goto(`${url}/trade-order-system.html?token=${token}`);

    // 1. Only the login page, with an empty address and no domain named anywhere on it; the app behind it cannot be reached.
    await page.waitForSelector('#loginGate', { state:'visible' });
    assert.equal(await page.inputValue('#loginEmail'), '', 'no address is filled in');
    assert.doesNotMatch(await page.evaluate(() => { const gate = document.getElementById('loginGate'); return gate.innerText + [...gate.querySelectorAll('[placeholder]')].map(el => el.placeholder).join(' '); }), /[a-z0-9-]+\.(com|cn|net)\b/i, 'the login page names no mail domain');
    assert.equal(await page.evaluate(() => document.querySelector('.sidebar').inert), true, 'the app behind is inert');
    await page.waitForTimeout(800);
    const beforeLogin = [...new Set(apiCalls)].filter(route => !['/api/login', '/api/health', '/api/ui-prefs'].includes(route));
    assert.deepEqual(beforeLogin, [], `nothing else is asked before the login: ${beforeLogin.join(', ')}`);
    assert.equal(await page.evaluate(() => macStorageMode), 'loading');

    // 2. An address that is not allowed gets a sentence, and nothing goes to 来财.
    await page.fill('#loginEmail', 'boss@gmail.com');
    await page.click('#loginSubmit');
    await page.waitForFunction(() => document.getElementById('loginError').textContent === '这个邮箱不能登录');
    assert.deepEqual(laicai.asked, []);

    // 3. The code: a wrong one says so, six right digits log in by themselves.
    await page.fill('#loginEmail', allowed);
    await page.click('#loginSubmit');
    await page.waitForSelector('#loginCode', { state:'visible' });
    assert.match(await page.textContent('#loginHint'), /info@example\.com/);
    assert.match(await page.textContent('#loginResend'), /秒后/);
    await page.fill('#loginCode', '111111');
    await page.waitForFunction(() => /验证码不对/.test(document.getElementById('loginError').textContent));
    assert.equal(await page.isVisible('#loginGate'), true);
    await page.fill('#loginCode', goodCode);
    await page.waitForSelector('#loginGate', { state:'hidden' });
    await page.waitForFunction(() => macStorageMode === 'ready');
    assert.equal(await page.evaluate(() => document.querySelector('.sidebar').inert), false);
    assert.deepEqual(laicai.asked.filter(name => name !== 'update/latest-mac.yml'), ['code', 'login', 'login']);

    // 4. Settings › 数据管理 names the account; logging out asks first and brings the login page back.
    await page.evaluate(() => { setPage('settings'); uiSettingsTab('data'); });
    await page.waitForSelector('#loginAccountRow', { state:'visible' });
    assert.match(await page.textContent('#loginAccountText'), /info@example\.com（来财：Kris）/);
    // The settings page rises, stands still for about 100 ms and rises again (its cards come in later): a click started in
    // that pause was lost on a slow WebKit runner (2026-12-24).
    await h.quiet(page);
    await page.click('#loginLogoutBtn');
    await page.waitForSelector('#confirmOkBtn', { state:'visible' });
    await Promise.all([page.waitForEvent('load'), page.click('#confirmOkBtn')]);
    await page.waitForSelector('#loginGate', { state:'visible' });
    assert.equal(laicai.asked.at(-1), 'logout');
    assert.equal((await fetch(`${url}/api/data`, { headers:{ Authorization:`Bearer ${token}` } })).status, 401);

    assert.deepEqual(errors, []);
    console.log('Company login page passed: login page first, code by mail logs in and reads the data, logout returns to it.');
  } finally {
    if (browser) await browser.close();
    server.kill('SIGTERM');
    await new Promise(resolve => server.once('exit', resolve));
    laicai.server.close();
    fs.rmSync(dataDir, { recursive:true, force:true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
