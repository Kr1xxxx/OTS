#!/usr/bin/env node
// 开着过零点（只在 CI 的 macOS 上跑）：窗口关着、软件留在菜单栏，过了零点它还得开着，后台也没换过，
// 页面自己看出换了一天、重算图标上的数字。V3.248 到 V3.252 就是在这里闪退的；现在外壳里不管时间，只有页面的钟。
//
// 做法：把打好的 App 开起来，用 sudo 把系统时钟拨到当天 23:59:50，等它过零点，再拨回来。
// 只换 TZ 时区不行：日期会变，但系统不发 NSCalendarDayChanged。
//
// 用法：node scripts/smoke-test-midnight.js --app mac-app/TradeOrderSystem.app [--day 12-31]
// --day：过哪一天的零点（今年的），不写就是今天。
// 会改系统时钟，所以没有 CI 这个环境变量就不跑。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { running, waitFor, launch, stop, describe, argument, backend } = require('./smoke-test-real-app');
const { withoutLogin } = require('./helpers/without-login');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const two = value => String(value).padStart(2, '0');
function setClock(date) {
  const text = `${two(date.getMonth() + 1)}${two(date.getDate())}${two(date.getHours())}${two(date.getMinutes())}${date.getFullYear()}.${two(date.getSeconds())}`;
  execFileSync('/usr/bin/sudo', ['-n', '/bin/date', text], { stdio:['ignore', 'ignore', 'inherit'] });
}

async function main() {
  if (process.platform !== 'darwin' || !process.env.CI) {
    console.log('Midnight check skipped (sets the system clock: macOS on CI only).');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-midnight-app-'));
  const app = path.join(root, 'TradeOrderSystem.app');
  execFileSync('/usr/bin/ditto', [path.resolve(argument('--app') || 'mac-app/TradeOrderSystem.app'), app]);
  withoutLogin(app);
  // The page says that it has seen the new day by making a PDF: the app writes a line for that, and nothing else in this
  // copy asks for one. It says so from inside `macBarContent`, which the page's own minute timer calls.
  const page = path.join(app, 'Contents', 'Resources', 'trade-order-system.html');
  const html = fs.readFileSync(page, 'utf8');
  const marker = 'appScriptCompleted = true;\nreportAppBooted();\n</script>';
  assert.equal(html.split(marker).length, 2, 'the page ends with its boot report');
  assert.ok(html.includes('\nsetInterval(syncMacBar, 60 * 1000);'), 'the page looks at the day every minute');
  fs.writeFileSync(page, html.replace(marker, () => marker.replace('</script>', `{
    const content = macBarContent;
    let day = datePickerToday();
    macBarContent = () => {
      if (day !== datePickerToday()) {
        day = datePickerToday();
        window.webkit.messageHandlers.savePdf.postMessage({ html:'<p>new day</p>', pages:1, name:'day.pdf' });
      }
      return content();
    };
  }\n</script>`)));
  const version = execFileSync('/usr/bin/defaults', ['read', path.join(app, 'Contents', 'Info'), 'CFBundleShortVersionString'], { encoding:'utf8' }).trim();
  const seen = 'OTS: PDF ready';
  const run = launch(app, version, 'midnight');
  let restore = () => {};
  try {
    assert.ok(await waitFor(() => fs.existsSync(run.ok) || !running(run.child), 90000) && fs.existsSync(run.ok), `the app did not start\n${describe(run)}`);
    assert.ok(!run.output().includes(seen), `no new day before midnight\n${describe(run)}`);
    const server = backend(run);
    // `withoutLogin` puts a wrapper in its place and renames the program.
    assert.match(server.name, /^ots-server/, `the Rust backend serves the page\n${describe(run)}`);
    // The window is closed, as it is at night: the app stays in the menu bar.
    const inApp = line => execFileSync('/usr/bin/osascript', ['-e', `tell application "System Events" to tell (first process whose unix id is ${run.child.pid}) to ${line}`], { encoding:'utf8', timeout:30000 }).trim();
    await sleep(2000);
    inApp('click (first button of window 1 whose subrole is "AXCloseButton")');
    assert.ok(await waitFor(() => inApp('count windows') === '0', 5000), 'the window is closed');
    // The real time is kept by a clock that setting the date does not move.
    const real = Date.now(), since = process.hrtime.bigint();
    const evening = new Date(real);
    const [month, day] = argument('--day').split('-').map(Number);
    if (day) evening.setMonth(month - 1, day);
    evening.setHours(23, 59, 50, 0);
    restore = () => setClock(new Date(real + Number((process.hrtime.bigint() - since) / 1000000n)));
    setClock(evening);
    const today = new Date().getDate();
    await waitFor(() => run.output().includes(seen) || !running(run.child), 100000);
    assert.notEqual(new Date().getDate(), today, 'midnight has passed');
    assert.ok(running(run.child), `the app quit at midnight (${run.child.signalCode || run.child.exitCode})\n${describe(run)}`);
    assert.deepEqual(backend(run), server, `the same backend is still there\n${describe(run)}`);
    assert.ok(run.output().includes(seen), `the page did not notice the new day\n${describe(run)}`);
  } finally {
    restore();
    await stop(run);
    fs.rmSync(root, { recursive:true, force:true });
  }
  console.log(`Midnight check passed: V${version} stayed open past midnight with its window closed, and its page noticed the new day.`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
