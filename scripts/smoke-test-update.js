#!/usr/bin/env node
// 真机更新检查（只在 CI 的 macOS 上跑）：把真的 App 开起来，从菜单点「检查更新…」、回车确认，
// 看它自己下载、校验、换上新版本、重新打开，最后逐个文件比对装好的 App 和发布的那一份。
//
// 1. 已发布的最新版 → 这次构建：老版本的更新程序装得上新包（V3.250 及更早只认完整包）。
// 2. 这次构建 → 下一版：只下载小更新包，Node 和图标从旧版本里拿。
// 3. 这次构建 → 换了图标的下一版：小更新包对不上，改下完整包，装好的 App 完好。
//
// 用法：node scripts/smoke-test-update.js --app mac-app/TradeOrderSystem.app [--from <已发布的 App>] [--shots 文件夹]
// 问 GitHub 的请求由塞进旧版本进程的 helpers/fake-github.m 转到这里的本机服务，别的都是真的：下载之后的每一步、
// 换包的脚本、新版本自己启动（新版本里没有塞东西）。App 的系统网络和证书校验不在这个检查里。
// 它用真正的数据目录（更新脚本用 open 打开新版本，环境变量带不过去），跑完会删掉，所以只在 CI 里跑。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { argument, waitFor } = require('./smoke-test-real-app');
const { withoutLogin } = require('./helpers/without-login');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const run = (tool, ...args) => execFileSync(tool, args, { encoding:'utf8', timeout:120000 }).trim();
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const support = path.join(os.homedir(), 'Library/Application Support/TradeOrderSystem');
const updateLog = path.join(os.homedir(), 'Library/Logs/TradeOrderSystem-update.log');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-real-update-'));
const library = path.join(root, 'fake-github.dylib');
const installed = path.join(root, 'Applications', 'TradeOrderSystem.app');
const arch = os.arch() === 'arm64' ? 'arm64' : 'x86_64';

const plist = (app, key) => run('/usr/libexec/PlistBuddy', '-c', `Print :${key}`, path.join(app, 'Contents/Info.plist'));
const setPlist = (app, key, value) => run('/usr/libexec/PlistBuddy', '-c', `Set :${key} ${value}`, path.join(app, 'Contents/Info.plist'));
const versionOf = app => plist(app, 'CFBundleShortVersionString');
const plus = (version, steps) => version.replace(/\d+$/, minor => String(Number(minor) + steps));
const carried = app => {
  const result = spawnSync('/usr/bin/plutil', ['-extract', 'OTSCarryOver', 'json', '-o', '-', path.join(app, 'Contents/Info.plist')], { encoding:'utf8' });
  return result.status === 0 ? JSON.parse(result.stdout) : {};
};
// The app as a later release would ship it: another version number, maybe another file, the seal renewed.
function nextRelease(app, version, change = () => {}) {
  const copy = path.join(root, `release-${version}`, 'TradeOrderSystem.app');
  run('/usr/bin/ditto', app, copy);
  setPlist(copy, 'CFBundleShortVersionString', version);
  change(copy);
  run('/usr/bin/codesign', '--force', '--sign', '-', '--identifier', 'com.local.tradeordersystem', '--timestamp=none', copy);
  return copy;
}
const pids = () => spawnSync('/usr/bin/pgrep', ['-f', `${installed}/Contents/MacOS/`], { encoding:'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
async function closeApp() {
  spawnSync('/usr/bin/pkill', ['-9', '-f', `${installed}/Contents/MacOS/`]);
  assert.ok(await waitFor(() => !spawnSync('/usr/bin/pgrep', ['-f', installed], { encoding:'utf8' }).stdout.trim(), 15000), 'the app and its server are gone');
}

// What the updater asks GitHub for: the latest release (API) and its files.
let port = 0;
let release = null;
let requests = [];
function answer(request, response) {
  const url = new URL(`https:/${request.url}`);   // /github.com/Kr1xxxx/… → https://github.com/Kr1xxxx/…
  requests.push(`${url.host}${url.pathname}`);
  if (url.host === 'api.github.com' && url.pathname === '/repos/Kr1xxxx/OTS/releases/latest') {
    response.writeHead(200, { 'Content-Type':'application/json' });
    response.end(JSON.stringify({ tag_name:`v${release.version}`, body:'测试更新', assets:release.files.map(file => ({
      name:path.basename(file), digest:`sha256:${sha256(file)}`,
      browser_download_url:`https://github.com/Kr1xxxx/OTS/releases/download/v${release.version}/${path.basename(file)}`
    })) }));
    return;
  }
  const file = url.host === 'github.com' && release.files.find(item => url.pathname === `/Kr1xxxx/OTS/releases/download/v${release.version}/${path.basename(item)}`);
  if (!file) { response.writeHead(404); response.end(); return; }
  response.writeHead(200, { 'Content-Type':'application/zip', 'Content-Length':fs.statSync(file).size });
  fs.createReadStream(file).pipe(response);
}

const shots = argument('--shots');
const shot = name => { if (shots) run('/usr/sbin/screencapture', '-x', path.join(shots, `${name}.png`)); };
const script = line => run('/usr/bin/osascript', '-e', `tell application "System Events" to ${line}`);
const readIf = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';

// expected: the packages that get downloaded, in order.
async function update(label, from, to, expected) {
  const version = versionOf(to);
  const before = versionOf(from);
  const files = path.join(root, `dist-${version}`);
  run(path.join(__dirname, 'package-mac-release.sh'), to, files, version);
  release = { version, files:fs.readdirSync(files).filter(name => name.endsWith('.zip')).map(name => path.join(files, name)) };
  fs.rmSync(installed, { recursive:true, force:true });
  fs.rmSync(support, { recursive:true, force:true });
  fs.rmSync(updateLog, { force:true });
  run('/usr/bin/ditto', from, installed);
  // No login in the copy that updates (as in the other tests), so that the question before the install is in front.
  withoutLogin(installed);
  requests = [];
  let output = '';
  const check = (condition, why) => {
    if (condition) return;
    shot(`${label}-failed`);
    assert.fail(`${label}: ${why}\nrequests: ${requests.join(', ')}\ninstaller log:\n${readIf(updateLog)}\napp output:\n${output.slice(-4000)}`);
  };
  const latest = 'api.github.com/repos/Kr1xxxx/OTS/releases/latest';
  const names = { full:`TradeOrderSystem-${version}-mac-${arch}.zip`, small:`TradeOrderSystem-${version}-mac-${arch}-small.zip` };
  const downloads = () => requests.filter(item => item !== latest).map(item => path.basename(item));

  const env = { HOME:process.env.HOME, PATH:process.env.PATH, TMPDIR:process.env.TMPDIR || os.tmpdir(), LANG:'zh_CN.UTF-8', DYLD_INSERT_LIBRARIES:library, OTS_FAKE_GITHUB_PORT:String(port) };
  const old = spawn(path.join(installed, 'Contents/MacOS/TradeOrderSystem'), [], { env, stdio:['ignore', 'pipe', 'pipe'] });
  for (const stream of [old.stdout, old.stderr]) stream.on('data', chunk => { output += chunk; });
  // The check a few seconds after the start only marks the button.
  check(await waitFor(() => requests.includes(latest), 90000), 'the app did not look for an update after its start');
  await sleep(3000);
  const [first] = pids();
  const inApp = line => script(`tell (first process whose unix id is ${first}) to ${line}`);
  check(downloads().length === 0, 'something was downloaded without a click');
  const checks = requests.length;
  inApp('set frontmost to true');
  inApp('click menu item "检查更新…" of menu 1 of menu bar item 2 of menu bar 1');
  check(await waitFor(() => requests.length > checks, 20000), '「检查更新…」 asked nobody');
  await sleep(2500);
  shot(`${label}-1-question`);
  script('key code 36');
  check(await waitFor(() => downloads().length > 0, 20000), 'the update was not confirmed or not downloaded');

  // The new version reports a working page, then the script deletes the old one: its log says so last.
  check(await waitFor(() => /removing the previous version|rolling back|aborted|cannot/.test(readIf(updateLog)) || output.includes('"state":"error"'), 180000), 'the update did not finish');
  check(readIf(updateLog).includes(`V${version} started; removing the previous version`), 'the new version did not start');
  await sleep(1500);
  shot(`${label}-2-updated`);
  const [second] = pids();
  check(second && second !== first, 'the new version is not running');
  assert.deepEqual(downloads(), expected.map(kind => names[kind]), `${label}: the packages downloaded`);
  assert.equal(versionOf(installed), version);
  run('/usr/bin/codesign', '--verify', '--deep', '--strict', installed);
  run('/usr/bin/diff', '-r', to, installed);
  check(!fs.readdirSync(support).some(name => name.startsWith('update-')), 'a marker of the update is left');
  // No backup of its own before an update (the owner, 2027-01-01). A released version from before that still makes one.
  const backups = path.join(support, 'backups');
  check(label === 'released' || !fs.existsSync(backups) || !fs.readdirSync(backups).some(name => name.includes('before-update')), 'the update made a backup of its own');
  await closeApp();
  const size = kind => `${kind} package, ${(fs.statSync(path.join(files, names[kind])).size / 1e6).toFixed(2)} MB`;
  console.log(`${label}: V${before} → V${version}, downloaded ${expected.map(size).join(', then ')}.`);
}

async function main() {
  if (process.platform !== 'darwin' || !process.env.CI) {
    console.log('Real update check skipped (macOS in CI only: it uses the real data folder of the app and deletes it afterwards).');
    return;
  }
  assert.ok(!fs.existsSync(support), `${support} exists; this check would delete it`);
  if (shots) fs.mkdirSync(shots, { recursive:true });
  fs.mkdirSync(path.dirname(installed), { recursive:true });
  const app = path.resolve(argument('--app') || 'mac-app/TradeOrderSystem.app');
  run('/usr/bin/clang', '-fobjc-arc', '-dynamiclib', '-framework', 'Foundation', '-o', library, path.join(__dirname, 'helpers/fake-github.m'));
  const server = http.createServer(answer);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  script('set autohide of dock preferences to true');   // it covers the 更新 button in the pictures
  try {
    if (argument('--from')) {
      const from = path.resolve(argument('--from'));
      // Has the release users run now the same Node and icon? If not, each of them downloads the full package once.
      const knowsSmall = Object.keys(carried(from)).length > 0;
      const same = knowsSmall && Object.entries(carried(app)).every(([file, digest]) => fs.existsSync(path.join(from, file)) && sha256(path.join(from, file)) === digest);
      if (!same) console.log(`::notice::Updating from V${versionOf(from)} to this build takes the full package once: node-runtime or the icon differs.`);
      await update('released', from, nextRelease(app, plus(versionOf(app), 1)), !knowsSmall ? ['full'] : same ? ['small'] : ['small', 'full']);
    }
    await update('small', app, nextRelease(app, plus(versionOf(app), 2)), ['small']);
    await update('other-icon', app, nextRelease(app, plus(versionOf(app), 3), copy => {
      const icon = path.join(copy, 'Contents/Resources/AppIcon.icns');
      fs.copyFileSync('/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericApplicationIcon.icns', icon);
      setPlist(copy, 'OTSCarryOver:Contents/Resources/AppIcon.icns', sha256(icon));
    }), ['small', 'full']);
  } finally {
    spawnSync('/usr/bin/pkill', ['-9', '-f', `${installed}/Contents/`]);
    server.close();
    server.closeAllConnections();
    fs.rmSync(root, { recursive:true, force:true });
    fs.rmSync(support, { recursive:true, force:true });
  }
  console.log('Real update check passed: the app updated itself, and what it installed is the released app, file by file.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
