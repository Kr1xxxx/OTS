// The two backends in one app (BackendSwitch.swift): what the Mac app asks the Node server for before the Rust one opens
// the data, and, with OTS_SERVER_BIN, how the Rust one makes room for Node after a fault of its own.
// The switch itself is in the Swift tests and, in the built app, in smoke-test-backend-fallback.js (macOS).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { freePortSync } = require('./helpers/free-port');
const { serverBin, serverCommand, spawnServer } = require('./helpers/start-server');

const token = 'a'.repeat(64);
const envFor = (dir, port) => ({
  ...process.env, TRADE_APP_DATA_DIR:dir, TRADE_APP_PORT:String(port), TRADE_API_TOKEN:token, TRADE_INSTANCE_NONCE:'b'.repeat(32), TRADE_APP_NO_OPEN:'1'
});
const ask = (port, route, body) => fetch(`http://127.0.0.1:${port}${route}`, {
  method:body ? 'POST' : 'GET', headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json' }, body:body && JSON.stringify(body)
});
async function healthy(port, child) {
  for (const end = Date.now() + 15000; Date.now() < end && child.exitCode === null; await new Promise(done => setTimeout(done, 50))) {
    try { const answer = await ask(port, '/api/health'); if (answer.ok) return answer.json(); } catch (_) {}
  }
  throw new Error('the server did not start');
}
const ended = child => child.exitCode !== null || child.signalCode ? Promise.resolve(child.exitCode) : new Promise(done => child.once('exit', done));
const backUp = dir => {
  const { command, args } = serverCommand({ bin:'' });
  return spawnSync(command, [...args, 'backup-before-rust'], { env:envFor(dir, freePortSync()), encoding:'utf8', timeout:30000 });
};
const orders = file => { const db = new DatabaseSync(file, { readOnly:true }); try { return db.prepare('SELECT COUNT(*) AS n FROM orders').get().n; } finally { db.close(); } };

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-handover-'));
  const running = [];
  const start = (options, port) => { const child = spawnServer({ env:{ ...envFor(dir, port), ...options.env }, stdio:'ignore' }, options); running.push(child); return child; };
  const database = path.join(dir, 'trade-order-system.sqlite');
  const backups = () => fs.readdirSync(path.join(dir, 'backups')).filter(name => name.includes('-before-rust') && name.endsWith('.sqlite'));
  try {
    const made = backUp(dir);
    assert.equal(made.status, 0, made.stderr);
    const name = made.stdout.trim();
    assert.match(name, /^trade-order-data-\d{8}-\d{6}-[0-9a-f]{6}-before-rust\.sqlite$/);
    assert.deepEqual(backups(), [name], 'the app gets the name of the one backup that was made');
    assert.equal(orders(path.join(dir, 'backups', name)), orders(database), 'the backup holds every order');
    assert(!fs.existsSync(path.join(dir, 'server.lock')), 'the data folder is free again');

    const port = freePortSync();
    const node = start({ bin:'' }, port);
    await healthy(port, node);
    assert.equal(backUp(dir).status, 75, 'while another copy of the app is open, that is what the app is told');
    assert.equal(backups().length, 1);
    node.kill();
    await ended(node);

    if (serverBin) {
      const before = await (async () => {
        const rust = start({ fault:'panic:installed', env:{ TRADE_EXIT_ON_PANIC:'1' } }, port);
        const { storageRevision } = await healthy(port, rust);
        assert.equal((await ask(port, '/api/restore-backup', { name })).status, 500, 'the request with the fault gets its answer');
        assert.equal(await ended(rust), 70, 'then the program ends, with a code of its own');
        return storageRevision;
      })();
      const next = start({ bin:'' }, port);
      const health = await healthy(port, next);
      assert.equal(health.storageMode, 'sqlite', 'Node goes on with the same data');
      assert(health.storageRevision >= before);
      next.kill();
      await ended(next);

      const alone = start({ fault:'panic:installed' }, port);
      await healthy(port, alone);
      assert.equal((await ask(port, '/api/restore-backup', { name })).status, 500);
      await new Promise(done => setTimeout(done, 800));
      assert.equal(alone.exitCode, null, 'without a program to follow it, it stays');
      alone.kill();
      await ended(alone);
    }

    const broken = path.join(dir, 'broken');
    fs.mkdirSync(broken);
    fs.writeFileSync(path.join(broken, 'trade-order-system.sqlite'), 'not a database');
    const failed = backUp(broken);
    assert.equal(failed.status, 1, 'a backup that cannot be made is said');
    assert(failed.stderr.trim());
    assert.equal(failed.stdout, '');
    console.log(`Hand-over between the backends: the backup before the switch${serverBin ? ', the end after a fault' : ''} passed.`);
  } finally {
    running.forEach(child => child.kill('SIGKILL'));
    fs.rmSync(dir, { recursive:true, force:true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
