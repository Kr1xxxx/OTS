#!/usr/bin/env node
// The comparison of two servers (scripts/server-diff.js) finds nothing between the server and itself, asks every route,
// and does find a server that rounds one number the other way.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { copyServerFiles } = require('./helpers/server-files');

const compare = (args, env = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [path.join(__dirname, 'server-diff.js'), ...args], { env:{ ...process.env, ...env }, stdio:['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.on('error', reject);
  child.on('close', code => resolve({ code, output }));
});

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-diff-test-'));
  try {
    copyServerFiles(dir);
    const store = path.join(dir, 'cost-store.js');
    const source = fs.readFileSync(store, 'utf8');
    const broken = source.replace('Math.round(number * 100)', 'Math.floor(number * 100)');
    assert.notEqual(broken, source, 'cost-store.js still rounds the amount in this way');
    fs.writeFileSync(store, broken);
    const bin = path.join(dir, 'server');
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'server.js')}"\n`, { mode:0o755 });

    const [same, found] = await Promise.all([compare(['--random', '40']), compare(['costs'], { OTS_SERVER_BIN:bin })]);
    assert.equal(same.code, 0, same.output);
    assert.equal(found.code, 1, found.output);
    assert.match(found.output, /"amount":29800\.01[\s\S]*"amount":29800,/, found.output);
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
  console.log('server comparison: ok');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
