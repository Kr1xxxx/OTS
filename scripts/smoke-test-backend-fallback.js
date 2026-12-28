#!/usr/bin/env node
// 新旧后台怎么换（只在 macOS 上跑，CI 用）：打好的 App 平时用 Rust 后台（ots-server）；它起不来、或者中途自己出错退出时，
// 外壳要换成包里的 Node，数据接着用、页面照常、说一句，并在数据文件夹的 backend-switch.json 里记下来（BackendSwitch.swift）。
//
// 1. 第一次用 Rust 打开数据之前，Node 先备份一份；
// 2. 别人让它退出（SIGTERM）：再起一次还是它，不算出错；
// 3. 它自己崩掉：Node 在同一个端口接着跑，页面还在；
// 4. 同一个版本再开：直接用 Node，也不再备份；
// 5. 一开始就起不来：Node 顶上，更新照样算装好了；
// 6. 体检说正常、订单却读不出来（页面只读）：换 Node，页面重新载入，更新照样算装好了。
//
// 用法：node scripts/smoke-test-backend-fallback.js --app mac-app/TradeOrderSystem.app [--shots 文件夹]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { running, argument, waitFor, launch, stop, describe, backend } = require('./smoke-test-real-app');
const { withoutLogin } = require('./helpers/without-login');

async function main() {
  if (process.platform !== 'darwin') {
    console.log('Backend fallback check skipped (requires macOS).');
    return;
  }
  const shots = argument('--shots');
  if (shots) fs.mkdirSync(shots, { recursive:true });
  const shot = name => { if (shots) execFileSync('/usr/sbin/screencapture', ['-x', path.join(shots, `${name}.png`)]); };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-real-fallback-'));
  const app = path.join(root, 'TradeOrderSystem.app');
  execFileSync('/usr/bin/ditto', [path.resolve(argument('--app') || 'mac-app/TradeOrderSystem.app'), app]);
  withoutLogin(app);
  const version = execFileSync('/usr/bin/defaults', ['read', path.join(app, 'Contents', 'Info'), 'CFBundleShortVersionString'], { encoding:'utf8' }).trim();
  const history = run => JSON.parse(fs.readFileSync(path.join(run.dataDir, 'backend-switch.json'), 'utf8'));
  const copies = run => fs.readdirSync(path.join(run.dataDir, 'backups')).filter(name => /-before-rust(-\d+)?\.sqlite$/.test(name));
  const started = async run => {
    assert.ok(await waitFor(() => fs.existsSync(run.ok) || !running(run.child), 90000) && fs.existsSync(run.ok), `the app did not start\n${describe(run)}`);
    return backend(run);
  };
  // The next server is there once the lock names another process that is alive.
  const follower = async (run, old) => {
    let next = null;
    await waitFor(() => { try { next = backend(run); } catch (_) {} return !running(run.child) || (next && next.pid !== old.pid); }, 30000);
    assert.ok(running(run.child) && next && next.pid !== old.pid, `no server followed\n${describe(run)}`);
    return next;
  };
  const port = run => JSON.parse(fs.readFileSync(run.lock, 'utf8')).port;
  const said = 'OTS: back on Node';
  // The words are on the page; a moment for them to slide in, and for the page's own message on top of them to go.
  const toast = async (run, ms = 1200) => {
    assert.ok(await waitFor(() => run.output().includes('OTS: the page says that Node took over'), 30000), `the page does not say it\n${describe(run)}`);
    await new Promise(done => setTimeout(done, ms));
  };
  try {
    const kept = path.join(root, 'kept');
    const run = launch(app, version, 'fallback');
    try {
      const first = await started(run);
      assert.equal(first.name, 'ots-server-itself', `the Rust backend serves the page\n${describe(run)}`);
      assert.deepEqual([history(run).backup], copies(run), 'one backup was made before it opened the data, and noted');
      assert.deepEqual(history(run).fallbacks, []);

      process.kill(first.pid, 'SIGTERM');
      const second = await follower(run, first);
      assert.equal(second.name, 'ots-server-itself', `asked to end, it is started again\n${describe(run)}`);
      assert.ok(!run.output().includes(said));

      const before = port(run);
      await new Promise(done => setTimeout(done, 1500));   // healthy, and watched again
      process.kill(second.pid, 'SIGABRT');   // Rust's standard library takes the first SIGSEGV from outside and goes on
      const third = await follower(run, second);
      assert.equal(third.name, 'node-runtime', `after a crash Node goes on\n${describe(run)}`);
      assert.equal(port(run), before, 'at the same address, so the open page keeps working');
      assert.ok(await waitFor(() => fs.existsSync(path.join(run.dataDir, 'backend-switch.json')) && history(run).fallbacks.length === 1, 10000));
      assert.equal(history(run).failedVersion, version);
      assert.match(history(run).fallbacks[0].reason, /^ended with 6/);
      await toast(run, 9000);
      shot('after-a-crash');
      fs.cpSync(run.dataDir, kept, { recursive:true });
    } finally { await stop(run); }

    const again = launch(app, version, 'again', dir => {
      fs.cpSync(kept, dir, { recursive:true });
      ['server.lock', `update-ok-${version}`].forEach(name => fs.rmSync(path.join(dir, name), { force:true }));
    });
    try {
      assert.equal((await started(again)).name, 'node-runtime', 'this version does not try the Rust backend again');
      assert.equal(copies(again).length, 1);
      assert.equal(history(again).fallbacks.length, 1, 'which is not one more failure');
      assert.ok(!again.output().includes(said));
    } finally { await stop(again); }

    // An order nested deeper than the Rust backend reads and no page writes: healthy, but /api/data answers 500.
    const unreadable = launch(app, version, 'unreadable', dir => {
      fs.cpSync(kept, dir, { recursive:true });
      ['server.lock', `update-ok-${version}`].forEach(name => fs.rmSync(path.join(dir, name), { force:true }));
      fs.writeFileSync(path.join(dir, 'backend-switch.json'), JSON.stringify({ backup:copies({ dataDir:dir })[0], fallbacks:[] }));
      const database = new DatabaseSync(path.join(dir, 'trade-order-system.sqlite'));
      const { id, data_json:text } = database.prepare('SELECT id, data_json FROM orders LIMIT 1').get();
      database.prepare('UPDATE orders SET data_json = ? WHERE id = ?').run(`${text.slice(0, -1)},"deep":${'['.repeat(1200)}${']'.repeat(1200)}}`, id);
      database.close();
    });
    try {
      assert.equal((await started(unreadable)).name, 'node-runtime', `Node takes over and the page is loaded again\n${describe(unreadable)}`);
      assert.ok(unreadable.output().includes('OTS: read-only recovery page is ready'), 'after the page had been read-only on the Rust backend');
      assert.ok(await waitFor(() => history(unreadable).fallbacks.length === 1, 10000));
      assert.equal(history(unreadable).failedVersion, version);
      assert.match(history(unreadable).fallbacks[0].reason, /^the page could not read the orders/);
      await toast(unreadable);
      shot('orders-unreadable');
    } finally { await stop(unreadable); }

    fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'ots-server'), '#!/bin/sh\necho "cannot run here" >&2\nexit 3\n');
    const broken = launch(app, version, 'broken');
    try {
      assert.equal((await started(broken)).name, 'node-runtime', `Node takes over\n${describe(broken)}`);
      assert.equal(history(broken).failedVersion, version);
      assert.match(history(broken).fallbacks[0].reason, /状态 3.*cannot run here/s);
      await toast(broken);
      shot('did-not-start');
    } finally { await stop(broken); }
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
  console.log(`Backend fallback check passed: V${version} runs on the Rust backend after a backup, and goes on with Node when that crashes, does not start or cannot read the orders.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
