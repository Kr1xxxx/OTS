#!/usr/bin/env node
// 开着过零点（只在 CI 的 macOS 上跑）：macOS 在后台线程上说「换了一天」，软件不能退，还要叫页面重算今天的任务。
// V3.248 到 V3.252 就是在这里闪退的。
//
// 做法：把打好的 App 开起来，用 sudo 把系统时钟拨到当天 23:59:50，等它过零点，再拨回来。
// 只换 TZ 时区不行：日期会变，但系统不发 NSCalendarDayChanged。
//
// 用法：node scripts/smoke-test-midnight.js --app mac-app/TradeOrderSystem.app
// 会改系统时钟，所以没有 CI 这个环境变量就不跑。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { running, waitFor, launch, stop, describe, argument } = require('./smoke-test-real-app');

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
  // The page says that it was asked for the new day by making a PDF: the app writes a line for that, and nothing else
  // in this copy asks for one.
  const page = path.join(app, 'Contents', 'Resources', 'trade-order-system.html');
  const html = fs.readFileSync(page, 'utf8');
  const marker = 'appScriptCompleted = true;\nreportAppBooted();\n</script>';
  assert.equal(html.split(marker).length, 2, 'the page ends with its boot report');
  fs.writeFileSync(page, html.replace(marker, () => marker.replace('</script>', `window.otsRefreshMacBar = () =>
    window.webkit.messageHandlers.savePdf.postMessage({ html:'<p>new day</p>', pages:1, name:'day.pdf' });\n</script>`)));
  const version = execFileSync('/usr/bin/defaults', ['read', path.join(app, 'Contents', 'Info'), 'CFBundleShortVersionString'], { encoding:'utf8' }).trim();
  const asked = 'OTS: PDF ready';
  const run = launch(app, version, 'midnight');
  let restore = () => {};
  try {
    assert.ok(await waitFor(() => fs.existsSync(run.ok) || !running(run.child), 90000) && fs.existsSync(run.ok), `the app did not start\n${describe(run)}`);
    assert.ok(!run.output().includes(asked), `nothing asks for a new day before midnight\n${describe(run)}`);
    // The real time is kept by a clock that setting the date does not move.
    const real = Date.now(), since = process.hrtime.bigint();
    const evening = new Date(real);
    evening.setHours(23, 59, 50, 0);
    restore = () => setClock(new Date(real + Number((process.hrtime.bigint() - since) / 1000000n)));
    setClock(evening);
    const today = new Date().getDate();
    await waitFor(() => run.output().includes(asked) || !running(run.child), 60000);
    assert.notEqual(new Date().getDate(), today, 'midnight has passed');
    assert.ok(running(run.child), `the app quit at midnight (${run.child.signalCode || run.child.exitCode})\n${describe(run)}`);
    assert.ok(run.output().includes(asked), `the page was not asked for the new day\n${describe(run)}`);
  } finally {
    restore();
    await stop(run);
    fs.rmSync(root, { recursive:true, force:true });
  }
  console.log(`Midnight check passed: V${version} stayed open and asked its page for the new day.`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
