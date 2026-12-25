// Temporary, not for main: runs the first part of test-detail-drawer-draft-ui (up to the step that timed out on macOS on
// 2026-12-25) again and again, several copies at a time, each in its own process and browser as in a normal run.
// Usage: node scripts/tmp-stress.js <copies> <minutes>
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const copies = Number(process.argv[2] || 3);
const minutes = Number(process.argv[3] || 5);
const source = fs.readFileSync(path.join(__dirname, 'test-detail-drawer-draft-ui.js'), 'utf8');
const from = source.indexOf('    // ===== 06 P1-1');
const to = source.indexOf('  } finally {', from);
if (from < 0 || to < 0) throw new Error('markers not found');
const cut = path.join(__dirname, 'tmp-first-part.js');
fs.writeFileSync(cut, `${source.slice(0, from)}    assert.deepEqual(errors, []);\n${source.slice(to)}`);
const preload = ['stable-evaluate', 'settled-click', 'timeout-report'].flatMap(name => ['--require', path.join(__dirname, 'helpers', `${name}.js`)]);
const until = Date.now() + minutes * 60000;
let runs = 0;
let bad = 0;
const times = [];
const once = () => new Promise(resolve => {
  const started = Date.now();
  const child = spawn(process.execPath, [...preload, cut], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.on('close', code => {
    runs += 1;
    times.push(Date.now() - started);
    if (code) {
      bad += 1;
      console.log(`\n--- run ${runs} failed after ${((Date.now() - started) / 1000).toFixed(1)}s\n${output.trim()}`);
    } else if (runs % 50 === 0) console.log(`${runs} runs, ${bad} failed`);
    resolve();
  });
});
Promise.all(Array.from({ length: copies }, async () => { while (Date.now() < until) await once(); })).then(() => {
  fs.rmSync(cut, { force: true });
  times.sort((a, b) => a - b);
  console.log(`\n${runs} runs, ${bad} failed; ${(times[0] / 1000).toFixed(1)} to ${(times.at(-1) / 1000).toFixed(1)} s, median ${(times[Math.floor(times.length / 2)] / 1000).toFixed(1)} s`);
});
