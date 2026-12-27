#!/usr/bin/env node
// 设置 › PI 抬头存在本机服务的 pi-settings.json：只收认得的字段、类型和长度不对就拒绝、文件坏了不当成没填过。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freePortSync } = require('./helpers/free-port');

const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-pi-settings-'));
const file = path.join(dir, 'pi-settings.json');

async function main() {
  const port = freePortSync();
  const token = 'pi-settings-test';
  const child = spawn(process.execPath, [path.join(root, 'mac-app', 'server.js')], {
    cwd:root, stdio:'ignore',
    env:{ ...process.env, TRADE_APP_PORT:String(port), TRADE_APP_DATA_DIR:dir, TRADE_API_TOKEN:token, TRADE_APP_NO_OPEN:'1', TRADE_RATES_OFFLINE:'1' }
  });
  try {
    const call = async (body, headers = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/pi-settings`, { ...(body ? { method:'POST', body:JSON.stringify(body) } : {}), headers:{ 'X-Trade-Token':token, 'Content-Type':'application/json', ...headers } });
      return { status:res.status, body:await res.json() };
    };
    for (let tries = 0; await call().then(() => false, () => true); tries += 1) {
      assert.ok(tries < 200, 'the server did not start');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal((await call(null, { 'X-Trade-Token':'wrong' })).status >= 400, true, 'needs the token like every other route');
    const empty = { companyName:'', address:'', phone:'', email:'', validDays:'15', paymentInfo:'', terms:'', logo:'' };
    assert.deepEqual((await call()).body.settings, empty);
    const logo = 'data:image/png;base64,iVBORw0KGgo=';
    const saved = await call({ companyName:' Example Co. ', address:'Line 1\nLine 2', logo, unknown:'x' });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.settings, { ...empty, companyName:'Example Co.', address:'Line 1\nLine 2', logo });
    assert.deepEqual((await call({ validDays:'', paymentInfo:'Bank' })).body.settings, { ...empty, companyName:'Example Co.', address:'Line 1\nLine 2', logo, validDays:'', paymentInfo:'Bank' }, 'other fields stay');
    assert.deepEqual((await call({ logo:'' })).body.settings.logo, '');
    for (const bad of [{ companyName:{} }, { companyName:'x'.repeat(201) }, { logo:'https://example.com/a.png' }, { logo:'data:image/svg+xml;base64,PHN2Zz4=' }, { logo:'data:image/png;base64,AA" onerror="x' }]) {
      assert.equal((await call(bad)).status, 400, JSON.stringify(bad).slice(0, 60));
    }
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the payment details are readable by the user only');
    fs.writeFileSync(file, '{ broken');
    assert.equal((await call()).status, 500);
    assert.equal((await call({ companyName:'New' })).status, 500);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ broken', 'an unreadable file is not overwritten');
    console.log('PI settings tests passed');
  } finally {
    child.kill();
    await new Promise(resolve => child.exitCode === null ? child.once('exit', resolve) : resolve());
    fs.rmSync(dir, { recursive:true, force:true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
