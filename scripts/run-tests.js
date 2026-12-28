#!/usr/bin/env node
// Runs every regression test and reports all results instead of stopping at the first failure.
// Usage: node scripts/run-tests.js [--list] [name-filter ...]
// --list prints the names of this run's tests, one per line (those it would skip too), and starts none.
//
// OTS_TEST_BROWSER=webkit runs the tests that open a browser a second time, in Playwright's WebKit instead of
// Chromium (see helpers/use-webkit.js). The tests that never open one are left out of that run: they would
// only repeat what the Chromium run showed.
//
// OTS_TEST_SHARD=K/N runs one of N parts of the list: the tests are dealt out in turn (the first to part 1, the second
// to part 2, ...), so the N parts together are every test once and a new test file lands in one of them by itself.
// CI uses it for every test job; the WebKit run, which takes about three times as long as the Chromium one, gets the
// most parts (.github/workflows/ci.yml).
//
// OTS_SERVER_BIN=<program> runs only the tests that start a server, against that program (helpers/start-server.js); the
// others would repeat what the run without it showed. test-server-diff compares Node with Node and is left out as well.
//
// OTS_TEST_NOW=<ISO time> runs every test as if it were that moment (see helpers/shift-clock.js): the clock of the
// test processes, the servers they start and the pages they open is moved there and keeps running. A weekly run on main
// does this with dates in the coming weeks (.github/workflows/clock.yml). A time without a zone is local time.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const scriptsDir = __dirname;
// page.evaluate that returns a page-side promise waits for it by polling (see the comment in that file): a pending
// promise handed straight to Playwright was now and then lost on CI ("Resulting promise was garbage collected").
const stableEvaluate = path.join(scriptsDir, 'helpers', 'stable-evaluate.js');
// click / dblclick / tap first wait until animations on the target and its ancestors have started (see the comment in
// that file): a click on an element that was still sliding in now and then landed beside it and did nothing.
const settledClick = path.join(scriptsDir, 'helpers', 'settled-click.js');
// A wait that runs out of time prints what the page looked like at that moment; without it a failure that shows up only
// now and then on CI leaves a line number and nothing to go on (see the comment in that file).
const timeoutReport = path.join(scriptsDir, 'helpers', 'timeout-report.js');
const inWebkit = process.env.OTS_TEST_BROWSER === 'webkit';
const useWebkit = path.join(scriptsDir, 'helpers', 'use-webkit.js');
// Tests that open a browser but cannot run in WebKit, each with its reason. A new test runs there by default.
const notInWebkit = new Map([
  ['test-whatsapp-chrome.js', 'loads the Chrome extension'],
  ['test-webkit-interactions-ui.js', 'imitates WebKit inside Chromium']
]);
// Tests that cannot run with a shifted clock, each with its reason (checked, not "it failed").
const notWithShiftedClock = new Map([
  ['test-sqlite-storage.js', 'the server ages staging and attachment files by Date.now() against their mtime, which the system writes on the real clock, so fresh files look a month old']
]);
const testNow = process.env.OTS_TEST_NOW || '';
if (testNow) {
  const at = Date.parse(testNow);
  if (!Number.isFinite(at)) throw new Error(`OTS_TEST_NOW is not a date: ${testNow}`);
  process.env.OTS_TEST_CLOCK_OFFSET = String(at - Date.now());
}
const shiftClock = path.join(scriptsDir, 'helpers', 'shift-clock.js');
const startsServer = name => /helpers\/start-server/.test(fs.readFileSync(path.join(scriptsDir, name), 'utf8'));
const opensBrowser = name => /require\('playwright'\)|helpers\/board-page/.test(fs.readFileSync(path.join(scriptsDir, name), 'utf8'));

// Opt-in live requests, never part of the default run.
const excluded = new Set(['test-tracking-api.js']);
// Need macOS tools (sips, swift).
const darwinOnly = new Set(['test-app-icon.js', 'native']);

const testFiles = fs.readdirSync(scriptsDir).filter(name => /^test-.*\.js$/.test(name) && !excluded.has(name) && (!process.env.OTS_SERVER_BIN || startsServer(name))).sort();
const commonPreload = [stableEvaluate, settledClick, timeoutReport].flatMap(file => ['--require', file]);
const preload = [
  ...(testNow ? ['--require', shiftClock] : []),
  ...commonPreload,
  ...(inWebkit ? ['--require', useWebkit] : [])
];
const tests = inWebkit
  ? testFiles.filter(opensBrowser)
    .map(name => ({ name: name.replace(/\.js$/, ''), file: name, command: process.execPath, args: [...preload, path.join(scriptsDir, name)] }))
  : [
    { name: 'check-project', command: process.execPath, args: [path.join(scriptsDir, 'check-project.js')], first: true },
    ...testFiles.map(name => ({ name: name.replace(/\.js$/, ''), file: name, command: process.execPath, args: [...preload, path.join(scriptsDir, name)] })),
    ...process.env.OTS_SERVER_BIN ? [] : [{ name: 'native', file: 'native', command: 'swift', args: ['run', 'TradeOrderSystemCoreTests'], cwd: path.join(root, 'mac-app', 'native') }]
  ];

// check-project (first) is not dealt out: it takes under a second and runs in every part.
function inShard(list, spec) {
  if (!spec) return list;
  const [, part, parts] = /^(\d+)\/(\d+)$/.exec(spec) || [];
  if (!(Number(part) >= 1 && Number(part) <= Number(parts))) {
    // Stop here: a part that does not exist would run nothing and report success.
    console.error(`OTS_TEST_SHARD is ${JSON.stringify(spec)}; it has to be K/N with K from 1 to N, for example 1/2`);
    process.exit(1);
  }
  let dealt = 0;
  return list.filter(test => test.first || dealt++ % Number(parts) === Number(part) - 1);
}

const shard = process.env.OTS_TEST_SHARD || '';
const listOnly = process.argv.includes('--list');
const filters = process.argv.slice(2).filter(arg => arg !== '--list');
const selected = inShard(tests, shard).filter(test => !filters.length || filters.some(filter => test.name.includes(filter)));
const concurrency = Math.max(1, Number(process.env.OTS_TEST_CONCURRENCY) || Math.min(4, os.availableParallelism?.() || os.cpus().length));
const results = [];
// The servers that tests start ask no exchange-rate source on the internet (mac-app/server.js, TRADE_RATES_OFFLINE).
const testEnv = { ...process.env, TRADE_RATES_OFFLINE: process.env.TRADE_RATES_OFFLINE ?? '1' };

function run(test) {
  if (darwinOnly.has(test.file) && process.platform !== 'darwin') {
    results.push({ test, status: 'skip', ms: 0, output: 'requires macOS' });
    return Promise.resolve();
  }
  if (inWebkit && notInWebkit.has(test.file)) {
    results.push({ test, status: 'skip', ms: 0, output: notInWebkit.get(test.file) });
    return Promise.resolve();
  }
  if (testNow && notWithShiftedClock.has(test.file)) {
    results.push({ test, status: 'skip', ms: 0, output: `shifted clock: ${notWithShiftedClock.get(test.file)}` });
    return Promise.resolve();
  }
  const started = Date.now();
  return new Promise(resolve => {
    const child = spawn(test.command, test.args, { cwd: test.cwd || root, env: testEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    let spawnError;
    child.once('error', error => { spawnError = error; });
    child.once('close', code => {
      const result = { test, status: !spawnError && code === 0 ? 'pass' : 'fail', ms: Date.now() - started, output: spawnError ? spawnError.message : output };
      results.push(result);
      console.log(`${result.status === 'pass' ? 'PASS' : 'FAIL'}  ${test.name}  (${(result.ms / 1000).toFixed(1)}s)`);
      resolve();
    });
  });
}

async function runPool(list) {
  const queue = [...list];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) await run(queue.shift());
  });
  await Promise.all(workers);
}

async function main() {
  if (listOnly) {
    selected.forEach(test => console.log(test.name));
    return;
  }
  const startedAt = Date.now();
  for (const test of selected.filter(test => test.first)) await run(test);
  await runPool(selected.filter(test => !test.first));

  const failed = results.filter(result => result.status === 'fail');
  const skipped = results.filter(result => result.status === 'skip');
  for (const result of failed) {
    console.log(`\n--- ${result.test.name} output ---\n${result.output.trim()}`);
  }
  for (const result of skipped) console.log(`SKIP  ${result.test.name}  (${result.output})`);
  const passed = results.length - failed.length - skipped.length;
  console.log(`\n${passed} passed, ${failed.length} failed, ${skipped.length} skipped in ${((Date.now() - startedAt) / 1000).toFixed(1)}s${shard ? ` (part ${shard})` : ''}`);
  if (testNow) console.log(`Clock shifted: the tests ran as if it were ${new Date(Date.parse(testNow)).toISOString()} (OTS_TEST_NOW=${testNow}).`);
  if (!selected.length) {
    console.log('No tests matched.');
    process.exitCode = 1;
  }
  if (failed.length) process.exitCode = 1;
}

main();
