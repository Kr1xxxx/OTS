#!/usr/bin/env node
// 公司邮箱登录（mac-app/company-login.js + server.js 的门）：验证码和令牌由一个假的来财设备接口给，地址只在本机回环上。
// 查：名单外的邮箱不去来财；登录后令牌存在 secrets/ 里、权限 600；来财说令牌失效（401 / 403）就退出，断网不退；
// 要登录的服务没登录时只放行登录接口，登录后放行，退出后又关上；不要求登录的服务（测试、手动起的）照旧。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freePortSync } = require('./helpers/free-port');
const { createCompanyLogin, emailProblem, emailHash, allowedEmailHashes } = require('../mac-app/company-login');

const root = path.resolve(__dirname, '..');
const allowed = 'info@example.com';
const allowedEmails = [allowed];
const goodCode = '135790';
const token = 'T'.repeat(43);
const deviceId = '11111111-2222-3333-4444-555555555555';

// The stand-in for 来财's /api/device/*: what it was asked, and how it answers the token check.
function startLaicai() {
  const calls = [];
  const state = { tokenAnswer:200 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const name = req.url.replace(/^\/api\/device\//, '');
      const body = raw ? JSON.parse(raw) : {};
      calls.push({ method:req.method, name, body, auth:req.headers.authorization || '', version:req.headers['x-ots-version'] });
      const reply = (status, data) => { res.writeHead(status, { 'Content-Type':'application/json' }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data)); };
      if (name === 'code') return reply(200, { ok:true, resend_after_s:60 });
      if (name === 'login') {
        if (body.code !== goodCode) return reply(400, { ok:false, error:'bad_code' });
        return reply(200, { device_id:deviceId, token, user:{ name:'Kris' }, allow_private:false, login:'required' });
      }
      if (name === 'logout') return reply(200, { ok:true });
      if (name === 'update/latest-mac.yml') return reply(state.tokenAnswer, {});
      return reply(404, { ok:false, error:'not_found' });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, calls, state, url:`http://127.0.0.1:${server.address().port}/api/device/` })));
}

const tick = () => new Promise(resolve => setTimeout(resolve, 50));

async function moduleChecks(laicai) {
  // The built-in list holds hashes only, so the public repository names no address or domain.
  assert.equal(allowedEmailHashes.length, 1);
  assert.match(allowedEmailHashes[0], /^[0-9a-f]{64}$/);
  assert.equal(emailProblem(allowed), '这个邮箱不能登录', 'a made-up address is not on the built-in list');
  const hashes = [emailHash(allowed)];
  assert.equal(emailProblem(allowed, hashes), '');
  assert.equal(emailProblem('INFO@Example.com'.toLowerCase(), hashes), '');
  // Every refused address gets the same sentence, which names no domain.
  assert.equal(emailProblem('someone@gmail.com', hashes), '这个邮箱不能登录');
  assert.equal(emailProblem('sales@example.com', hashes), '这个邮箱不能登录');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-login-'));
  const file = path.join(dir, 'secrets', 'company-login.json');
  const login = createCompanyLogin({ allowedEmails, file, required:true, baseUrl:laicai.url, appVersion:'3.0', deviceName:'OTS test' });
  try {
    assert.equal(login.isOpen(), false);
    assert.deepEqual(login.status(), { required:true, loggedIn:false, email:'', name:'' });

    // An address off the list never reaches 来财.
    await assert.rejects(login.requestCode('sales@example.com'), /这个邮箱不能登录/);
    await assert.rejects(login.requestCode('a@b.com'), /这个邮箱不能登录/);
    assert.equal(laicai.calls.length, 0);

    assert.deepEqual(await login.requestCode(' Info@Example.com '), { ok:true, email:allowed, resendAfterS:60 });
    assert.deepEqual(laicai.calls.at(-1).body, { v:1, email:allowed, platform:'ots', device:{ platform:'ots' } });

    await assert.rejects(login.verify(allowed, '12345'), /6 位数字/);
    await assert.rejects(login.verify(allowed, '000000'), /验证码不对/);
    assert.equal(login.isOpen(), false);

    assert.deepEqual(await login.verify(allowed, ' 135 790 '), { ok:true, loggedIn:true, email:allowed, name:'Kris' });
    assert.deepEqual(laicai.calls.at(-1).body.device, { name:'OTS test', app_version:'3.0', platform:'ots' });
    assert.equal(laicai.calls.at(-1).body.platform, 'ots');
    assert.equal(login.isOpen(), true);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the token file is private');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, token);

    // The same Mac logs in again under its device id.
    await login.verify(allowed, goodCode);
    assert.equal(laicai.calls.at(-1).body.device_id, deviceId);

    // The order sync asks through here: the token and the version go along; without a login nothing is sent.
    await login.authorized('ots/orders', { method:'POST' });
    assert.deepEqual([laicai.calls.at(-1).name, laicai.calls.at(-1).auth, laicai.calls.at(-1).version], ['ots/orders', `Bearer ${token}`, '3.0']);
    const sofar = laicai.calls.length;
    const nobody = createCompanyLogin({ allowedEmails, file:path.join(dir, 'nobody.json'), required:true, baseUrl:laicai.url });
    assert.equal((await nobody.authorized('ots/orders', { method:'POST' })).status, 401);
    assert.equal(laicai.calls.length, sofar);

    // No network: stays logged in.
    const offline = createCompanyLogin({ allowedEmails, file, required:true, baseUrl:'http://127.0.0.1:9/api/device/' });
    offline.status({ check:true });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(offline.isOpen(), true, 'a check that cannot reach 来财 keeps the login');

    // 来财 says the token is no longer good (成员页「停用」 or 「重新登录」): logged out, the address is kept.
    laicai.state.tokenAnswer = 403;
    const restarted = createCompanyLogin({ allowedEmails, file, required:true, baseUrl:laicai.url });
    assert.equal(restarted.status({ check:true }).loggedIn, true, 'the answer does not wait for the check');
    for (let i = 0; i < 40 && JSON.parse(fs.readFileSync(file, 'utf8')).token; i++) await tick();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, '', 'a revoked token is forgotten');
    assert.equal(restarted.isOpen(), true, 'this run stays open, so edits made since opening still save');
    assert.equal(createCompanyLogin({ allowedEmails, file, required:true, baseUrl:laicai.url }).isOpen(), false, 'the next start asks for a code');
    assert.equal(laicai.calls.at(-1).auth, `Bearer ${token}`);
    assert.equal('suggestedEmail' in restarted.status(), false, 'no address is offered to the page');
    laicai.state.tokenAnswer = 200;

    // Logging out tells 来财 and forgets the token.
    await restarted.verify(allowed, goodCode);
    assert.deepEqual(await restarted.logout(), { ok:true, loggedIn:false });
    assert.equal(laicai.calls.at(-1).name, 'logout');
    assert.equal(restarted.isOpen(), false);

    // A server that does not ask for a login is always open.
    assert.equal(createCompanyLogin({ allowedEmails, file:path.join(dir, 'none.json'), required:false }).isOpen(), true);
  } finally {
    fs.rmSync(dir, { recursive:true, force:true });
  }
}

async function startServer(env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-login-server-'));
  const port = freePortSync();
  const apiToken = `login-test-${process.pid}`;
  const child = spawn(process.execPath, [path.join(root, 'mac-app', 'server.js')], {
    env:{ ...process.env, TRADE_APP_PORT:String(port), TRADE_APP_DATA_DIR:dataDir, TRADE_API_TOKEN:apiToken, TRADE_APP_NO_OPEN:'1', ...env },
    stdio:'ignore'
  });
  const url = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 200 && !ready; i++) {
    try { ready = (await fetch(`${url}/api/health`)).ok; } catch (_) { await tick(); }
  }
  assert.ok(ready, 'server starts');
  const call = async (route, body) => {
    const response = await fetch(url + route, { method:body ? 'POST' : 'GET', headers:{ Authorization:`Bearer ${apiToken}`, 'Content-Type':'application/json' }, ...(body ? { body:JSON.stringify(body) } : {}) });
    return { status:response.status, data:await response.json().catch(() => ({})) };
  };
  const stop = async () => {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(dataDir, { recursive:true, force:true });
  };
  return { call, stop };
}

async function serverChecks(laicai) {
  const gated = await startServer({ TRADE_LOGIN_REQUIRED:'1', TRADE_LAICAI_URL:laicai.url, TRADE_LOGIN_ALLOWED_EMAILS:allowed });
  try {
    for (const route of ['/api/data', '/api/revision', '/api/subscriptions', '/api/my-tasks', '/api/backups', '/attachments/x.png']) {
      const { status, data } = await gated.call(route);
      assert.equal(status, 401, `${route} is closed before the login`);
      assert.equal(data.code, 'login_required');
    }
    assert.equal((await gated.call('/api/save', { state:{}, baseRevision:0 })).status, 401);
    for (const route of ['save', 'move', 'delete', 'reschedule', 'columns/save', 'columns/delete', 'categories/rename']) assert.equal((await gated.call(`/api/my-tasks/${route}`, {})).status, 401, `my-tasks/${route} is closed before the login`);
    const first = await gated.call('/api/login?check=1');
    assert.equal(first.status, 200);
    assert.equal(first.data.required, true);
    assert.equal(first.data.loggedIn, false);

    const refused = await gated.call('/api/login/code', { email:'boss@gmail.com' });
    assert.equal(refused.status, 400);
    assert.equal(refused.data.message, '这个邮箱不能登录');
    assert.equal((await gated.call('/api/login/code', { email:allowed })).data.ok, true);
    const wrong = await gated.call('/api/login/verify', { email:allowed, code:'000000' });
    assert.equal(wrong.status, 400);
    assert.match(wrong.data.message, /验证码不对/);
    const right = await gated.call('/api/login/verify', { email:allowed, code:goodCode });
    assert.deepEqual(right.data, { ok:true, loggedIn:true, email:allowed, name:'Kris' });

    assert.equal((await gated.call('/api/data')).status, 200, 'open after the login');
    assert.equal((await gated.call('/api/login')).data.loggedIn, true);

    assert.equal((await gated.call('/api/login/logout', {})).data.ok, true);
    assert.equal((await gated.call('/api/data')).status, 401, 'closed again after logging out');
  } finally {
    await gated.stop();
  }

  const open = await startServer({ TRADE_LOGIN_REQUIRED:'' });
  try {
    assert.equal((await open.call('/api/data')).status, 200, 'a server outside the app asks for no login');
    assert.equal((await open.call('/api/login')).data.required, false);
  } finally {
    await open.stop();
  }
}

(async () => {
  const laicai = await startLaicai();
  try {
    await moduleChecks(laicai);
    await serverChecks(laicai);
    console.log('Company login passed: only listed addresses, token kept private, revoked token logs out, server closed until login.');
  } finally {
    laicai.server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
