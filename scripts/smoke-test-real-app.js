#!/usr/bin/env node
// 真机启动检查（只在 macOS 上跑）：把打好的 App 真的开起来（Swift 壳 + WKWebView + 包里的后台），
// 用临时数据目录，看它能不能走到「页面报告已启动」这一步。其它界面测试都跑在 Chromium 里，
// 只有这里用的是用户实际用的那个 WebKit 和那个原生壳。
//
// 1. 正常的包：放一个 update-pending-<版本>（假装刚更新完），App 起来后页面发 appBooted，
//    原生端写出 update-ok-<版本>。更新器靠这个文件判断「新版本能用」。
// 2. 坏掉的包：同一个 App 拷一份，让页面主脚本在启动时抛错。窗口照样能开、页面照样「加载完成」，
//    但不能写 update-ok，这样更新器才会把它退回旧版本。
// 3. 「出 PI」：页面交一张纸给原生端，做得出 PDF（到系统的保存框为止）。
// 4. 开着过零点：macOS 在后台线程上说「换了一天」，软件不能退，还要叫页面重算今天的任务（V3.248 到 V3.252 会闪退）。
//
// 用法：node scripts/smoke-test-real-app.js --app mac-app/TradeOrderSystem.app
// 给 CI 用。在自己的 Mac 上跑之前先退出 OTS：App 只允许开一份，开着的话这里起的那一份会直接退出。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : '';
}
const running = child => child.exitCode === null && child.signalCode === null;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

async function waitFor(check, timeoutMs, stepMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(stepMs);
  }
  return check();
}

// Starts the app's own executable (so the environment reaches it) on an empty data folder that
// claims an update to this version is waiting to be confirmed.
function launch(app, version, label, setup = () => {}, env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `ots-real-${label}-`));
  setup(dataDir);
  fs.writeFileSync(path.join(dataDir, `update-pending-${version}`), 'previous\n');
  let output = '';
  const child = spawn(path.join(app, 'Contents', 'MacOS', 'TradeOrderSystem'), [], {
    env: { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR || os.tmpdir(), LANG: 'zh_CN.UTF-8', TRADE_APP_DATA_DIR: dataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  return {
    child, dataDir,
    ok: path.join(dataDir, `update-ok-${version}`),
    pending: path.join(dataDir, `update-pending-${version}`),
    lock: path.join(dataDir, 'server.lock'),
    output: () => output
  };
}

// A time zone in which the next midnight is at least `seconds` away and at most a minute more. The app reads it from
// TZ, so its day changes for real while the clock of the machine stays right.
function zoneBeforeMidnight(seconds, now = Date.now()) {
  const midnight = Math.ceil((now + seconds * 1000) / 60000);
  let offset = 1440 - midnight % 1440;
  if (offset > 720) offset -= 1440;
  const two = value => String(value).padStart(2, '0');
  const size = Math.abs(offset);
  return { zone:`GMT${offset < 0 ? '-' : '+'}${two(Math.floor(size / 60))}${two(size % 60)}`, midnight:midnight * 60000 };
}

// The program behind the page: { pid, name }.
function backend(run) {
  const { pid } = JSON.parse(fs.readFileSync(run.lock, 'utf8'));
  return { pid, name:path.basename(execFileSync('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { encoding:'utf8' }).trim()) };
}

// The app is killed, not quit (a quit may ask about unsaved work); its server leaves with it.
async function stop(run) {
  let serverPid = 0;
  try { serverPid = Number(JSON.parse(fs.readFileSync(run.lock, 'utf8')).pid) || 0; } catch (_) {}
  if (running(run.child)) {
    run.child.kill('SIGKILL');
    await new Promise(resolve => run.child.once('exit', resolve));
  }
  if (serverPid && !await waitFor(() => !alive(serverPid), 10000)) {
    try { process.kill(serverPid, 'SIGKILL'); } catch (_) {}
  }
  fs.rmSync(run.dataDir, { recursive: true, force: true });
}

function describe(run) {
  let files = [];
  try { files = fs.readdirSync(run.dataDir); } catch (_) {}
  return `data folder: ${files.join(', ') || '(empty)'}\napp output:\n${run.output() || '(none)'}`;
}

async function main() {
  if (process.platform !== 'darwin') {
    console.log('Real app boot check skipped (requires macOS).');
    return;
  }
  const app = path.resolve(argument('--app') || 'mac-app/TradeOrderSystem.app');
  const page = path.join(app, 'Contents', 'Resources', 'trade-order-system.html');
  assert.ok(fs.existsSync(page), `no built app at ${app}`);
  const version = execFileSync('/usr/bin/defaults', ['read', path.join(app, 'Contents', 'Info'), 'CFBundleShortVersionString'], { encoding: 'utf8' }).trim();
  assert.match(version, /^\d+\.\d+$/, 'app version');

  // 1. The app as built.
  const good = launch(app, version, 'good');
  try {
    const confirmed = await waitFor(() => fs.existsSync(good.ok) || !running(good.child), 90000);
    assert.ok(confirmed && fs.existsSync(good.ok), `the built app did not report a working page within 90 s\n${describe(good)}`);
    assert.ok(await waitFor(() => !fs.existsSync(good.pending), 5000), 'update-pending is cleared once the page reported in');
    assert.ok(running(good.child), `the app is still running after its page booted\n${describe(good)}`);
    assert.equal(backend(good).name, 'ots-server', `the Rust backend serves the page\n${describe(good)}`);
  } finally { await stop(good); }

  // A previously initialized but now missing database must reach the read-only page, not keep
  // restarting its service or create an empty database. The page reports in after rendering that state.
  const recovery = launch(app, version, 'recovery', dir => {
    fs.writeFileSync(path.join(dir, 'sqlite-storage.json'), JSON.stringify({ databaseId:'missing-fixture' }));
  });
  try {
    const drawn = 'OTS: read-only recovery page is ready';
    await waitFor(() => recovery.output().includes(drawn) || !running(recovery.child), 90000);
    assert.ok(recovery.output().includes(drawn) && running(recovery.child), `read-only recovery page did not start\n${describe(recovery)}`);
    assert.ok(fs.existsSync(recovery.pending) && !fs.existsSync(recovery.ok), 'a read-only page preserves rollback to the previous version');
    assert.ok(!fs.existsSync(path.join(recovery.dataDir, 'trade-order-system.sqlite')), 'no fresh database replaces the missing one');
  } finally { await stop(recovery); }

  // The same app with another end to its page's script.
  const copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-real-app-copy-'));
  const copyApp = path.join(copyRoot, 'TradeOrderSystem.app');
  execFileSync('/usr/bin/ditto', [app, copyApp]);
  const copyPage = path.join(copyApp, 'Contents', 'Resources', 'trade-order-system.html');
  const html = fs.readFileSync(copyPage, 'utf8');
  const marker = 'appScriptCompleted = true;\nreportAppBooted();\n</script>';
  assert.equal(html.split(marker).length, 2, 'the page ends with its boot report');

  // 「出 PI」: the page hands over a sheet and the app makes a PDF of it, up to the save panel.
  fs.writeFileSync(copyPage, html.replace(marker, () => marker.replace('</script>', `setTimeout(() => {
    const sheets = piSheets(piData({ num:'K1', client:'Example', amount:10 }, {}, { companyName:'Example Co.' }));
    window.webkit.messageHandlers.savePdf.postMessage({ html:piDocument(sheets), pages:sheets.length, name:'PI-K1-Example.pdf' });
  }, 1000);\n</script>`)));
  const paper = launch(copyApp, version, 'paper');
  try {
    const made = 'OTS: PDF ready';
    await waitFor(() => paper.output().includes(made) || !running(paper.child), 90000);
    assert.ok(paper.output().includes(made) && running(paper.child), `the page's PI did not become a PDF\n${describe(paper)}`);
  } finally { await stop(paper); }

  // Midnight passes while the app is open. The page says that it was asked for the new day by making a PDF: the app
  // writes a line for that, and nothing else in this copy asks for one.
  fs.writeFileSync(copyPage, html.replace(marker, () => marker.replace('</script>', `window.otsRefreshMacBar = () =>
    window.webkit.messageHandlers.savePdf.postMessage({ html:'<p>new day</p>', pages:1, name:'day.pdf' });\n</script>`)));
  const { zone, midnight } = zoneBeforeMidnight(90);
  const night = launch(copyApp, version, 'night', undefined, { TZ:zone });
  try {
    const asked = 'OTS: PDF ready';
    assert.ok(await waitFor(() => fs.existsSync(night.ok) || !running(night.child), midnight - Date.now() - 5000) && fs.existsSync(night.ok),
      `the page was not ready before midnight, so this check proves nothing (${zone})\n${describe(night)}`);
    assert.ok(!night.output().includes(asked), `nothing asks for the new day before midnight (${zone})\n${describe(night)}`);
    await waitFor(() => night.output().includes(asked) || !running(night.child), midnight - Date.now() + 120000);
    assert.ok(running(night.child), `the app quit at midnight (${zone}, ${night.child.signalCode || night.child.exitCode})\n${describe(night)}`);
    assert.ok(night.output().includes(asked), `the page was not asked for the new day (${zone})\n${describe(night)}`);
  } finally { await stop(night); }

  // A page whose script throws while starting.
  fs.writeFileSync(copyPage, html.replace(marker, `throw new Error("broken build");\n${marker}`));
  const bad = launch(copyApp, version, 'bad');
  try {
    // Its server came up (so the window is loading the page), then give the page as long as the good one needed, and more.
    assert.ok(await waitFor(() => fs.existsSync(bad.lock) || !running(bad.child), 60000) && fs.existsSync(bad.lock),
      `the broken copy did not start its server, so this check proves nothing\n${describe(bad)}`);
    await waitFor(() => fs.existsSync(bad.ok) || !running(bad.child), 25000);
    assert.equal(fs.existsSync(bad.ok), false, 'a page whose script throws on start must not confirm the update');
    assert.ok(fs.existsSync(bad.pending), 'update-pending stays, so the installer rolls back');
    assert.ok(running(bad.child), `the broken copy was running the whole time\n${describe(bad)}`);
  } finally {
    await stop(bad);
    fs.rmSync(copyRoot, { recursive: true, force: true });
  }
  console.log(`Real app boot check passed: V${version} in its own window (WKWebView) confirmed a working page, made a PDF and stayed open past midnight; a copy whose script throws on start did not.`);
}

module.exports = { running, argument, waitFor, launch, stop, describe, backend };
if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
