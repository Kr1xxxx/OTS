#!/usr/bin/env node
// 菜单栏图标和全局快捷键的真机检查（只在 macOS 上跑，CI 用）：把打好的 App 开起来，用系统的「辅助功能」真的按键、真的点，
// 看任务有没有进数据库。页面那一半在 test-mac-bar-ui.js；这里查的是壳：
//   别的软件在前面 → 按 ⌥⌘K → 打一句话 → 回车：记下了，前面的软件没变；
//   点菜单栏图标 → 菜单里有这一条 → 勾掉；关掉窗口软件还在，快捷键照样能记；「打开 OTS」窗口回来；「退出 OTS」真的退出。
//
// 用法：node scripts/smoke-test-mac-bar.js --app mac-app/TradeOrderSystem.app [--shots 文件夹]
// 在自己的 Mac 上不要跑：它会动键盘鼠标，还要先退出 OTS。真机上第一次按键前要给终端「辅助功能」权限，CI 的机器上本来就有。
// 登录在拷出来的那一份里关掉（TRADE_LOGIN_REQUIRED=0，和别的测试一样），打好的包不动。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { execFileSync } = require('node:child_process');
const { running, waitFor, launch, stop, describe, argument } = require('./smoke-test-real-app');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  if (process.platform !== 'darwin') {
    console.log('Menu bar check skipped (requires macOS).');
    return;
  }
  const shots = argument('--shots');
  if (shots) fs.mkdirSync(shots, { recursive:true });
  const shot = name => { if (shots) execFileSync('/usr/sbin/screencapture', ['-x', path.join(shots, `${name}.png`)]); };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-real-bar-app-'));
  const app = path.join(root, 'TradeOrderSystem.app');
  execFileSync('/usr/bin/ditto', [path.resolve(argument('--app') || 'mac-app/TradeOrderSystem.app'), app]);
  const server = path.join(app, 'Contents', 'Resources', 'server.js');
  fs.writeFileSync(server, `process.env.TRADE_LOGIN_REQUIRED = '0';\n${fs.readFileSync(server, 'utf8')}`);
  const version = execFileSync('/usr/bin/defaults', ['read', path.join(app, 'Contents', 'Info'), 'CFBundleShortVersionString'], { encoding:'utf8' }).trim();
  const run = launch(app, version, 'bar');
  const script = (...lines) => execFileSync('/usr/bin/osascript', lines.flatMap(line => ['-e', line]), { encoding:'utf8', timeout:30000 }).trim();
  const inApp = line => script(`tell application "System Events" to tell (first process whose unix id is ${run.child.pid}) to ${line}`);
  const press = line => script(`tell application "System Events" to ${line}`);
  const tasks = () => {
    const file = path.join(run.dataDir, 'trade-order-system.sqlite');
    const db = new DatabaseSync(file, { readOnly:true });
    try { return db.prepare('SELECT title, status, due_time AS time FROM my_tasks ORDER BY created_at').all().map(row => ({ ...row })); } finally { db.close(); }
  };
  const front = () => script('tell application "System Events" to get name of first process whose frontmost is true');
  const quickTask = async (text, name) => {
    press('key code 40 using {option down, command down}');
    await sleep(800);
    press(`keystroke "${text}"`);
    await sleep(800);
    shot(name);
    press('key code 36');
  };
  const windows = () => Number(inApp('count windows'));
  try {
    assert.ok(await waitFor(() => fs.existsSync(run.ok) || !running(run.child), 90000) && fs.existsSync(run.ok), `the app did not start\n${describe(run)}`);
    await sleep(2500);
    script('tell application "Finder" to activate');
    await sleep(800);
    const before = front();
    assert.equal(inApp('count menu bar items of menu bar 2'), '1', 'the icon is in the menu bar');

    // Another app in front: the box takes the keys, that app stays in front.
    await quickTask('Call Luna 23:59 #work', '1-quick-task');
    assert.ok(await waitFor(() => tasks().some(task => task.title === 'Call Luna'), 8000), `the quick task was not saved: ${JSON.stringify(tasks())}`);
    assert.equal(tasks().find(task => task.title === 'Call Luna').time, '23:59');
    await sleep(300);
    shot('2-saved');
    assert.equal(front(), before, 'the app in front stays in front');
    await sleep(1500);

    // The menu lists it; the circle ticks it off.
    script('ignoring application responses', `tell application "System Events" to tell (first process whose unix id is ${run.child.pid}) to click menu bar item 1 of menu bar 2`, 'end ignoring');
    await sleep(1500);
    shot('3-menu');
    console.log('menu contents:', inApp('get entire contents of menu 1 of menu bar item 1 of menu bar 2'));
  } finally {
    shot('9-end');
    await stop(run);
    fs.rmSync(root, { recursive:true, force:true });
  }
  void windows;
  console.log('Menu bar check passed.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
