#!/usr/bin/env node
// 每日简报发到飞书的那一半（mac-app/daily-brief.js 和 feishu-notify.js 的 sendDailyBrief），全程用假的 lark-cli：
// - 到点才发，一天一次；重启、第二个窗口再交一次都不重发；到点时没开，当天打开后补发；
// - 刚打开、刚把时间改到已经过了的点：从明天起；关掉就不发；
// - 没发出去：确定没到的 10 分钟后再试；可能到了的只在同一个幂等键还管用的一小时里试；
// - 记不下来（磁盘满）就不发；文件里只有哪天、发没发，没有客户和金额；
// - 卡片里客户写的字是纯文本；卡片没被收下就换成 Markdown，同一个幂等键；没登录、没配置飞书不发。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freePortSync } = require('./helpers/free-port');
const { createDailyBrief } = require('../mac-app/daily-brief');
const { createFeishuNotifier } = require('../mac-app/feishu-notify');

const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-daily-brief-'));
const at = text => new Date(`${text}:00`);
const brief = date => ({ date, title:`今天要做的 · ${date}`, rows:[{ icon:'💵', title:'要收的钱 1 笔', amount:'$2,575', lines:['Harbor Hair $2,575 USD'] }] });
const plan = (time = '09:00', extra = {}) => ({ on:true, time, briefs:['2026-12-26', '2026-12-27', '2026-12-28'].map(brief), ...extra });

function lab(name) {
  const box = { now:at('2026-12-26T08:59'), sent:[], fail:null, allowed:true, file:path.join(dir, `${name}.json`) };
  box.start = () => createDailyBrief({
    file:box.file, now:() => box.now, canSend:() => box.allowed, checkEveryMs:3600000,
    send:async item => { box.sent.push(item); if (box.fail) throw box.fail; }
  });
  return box;
}
const failure = (larkKind, message = '没发出去') => Object.assign(new Error(message), { larkKind });

async function schedule() {
  const box = lab('schedule');
  let daily = box.start();
  await daily.run();
  assert.equal(box.sent.length, 0, 'no plan, nothing to send');
  assert.equal(daily.plan(plan()).status, '');
  await daily.run();
  assert.equal(box.sent.length, 0, 'not yet nine');
  box.now = at('2026-12-26T09:00');
  // Two checks at once (the timer and a page that has just handed over its plan).
  daily.plan(plan());
  await daily.run();
  assert.deepEqual(box.sent.map(item => item.date), ['2026-12-26']);
  assert.equal(daily.status().status, 'sent');
  await daily.run();
  daily = box.start();
  daily.plan(plan());
  await daily.run();
  assert.equal(box.sent.length, 1, 'a restart does not send it again');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(box.file, 'utf8'))).sort(), ['at', 'date', 'status'], 'nothing of the brief is stored');

  // The next day without a page: the plan from yesterday covers it. A restart alone sends nothing until a page has read the data.
  box.now = at('2026-12-27T09:00');
  await daily.run();
  assert.deepEqual(box.sent.map(item => item.date), ['2026-12-26', '2026-12-27']);
  box.now = at('2026-12-28T14:00');
  daily = box.start();
  await daily.run();
  assert.equal(box.sent.length, 2);
  daily.plan(plan());
  await daily.run();
  assert.equal(box.sent.at(-1).date, '2026-12-28', 'opened late: sent the same day');
  box.now = at('2026-12-29T09:00');
  await daily.run();
  assert.equal(box.sent.length, 3, 'a day outside the plan is not sent');
}

async function changes() {
  const box = lab('changes');
  box.now = at('2026-12-26T14:00');
  const daily = box.start();
  assert.equal(daily.plan(plan('09:00', { changed:true })).status, 'skipped');
  await daily.run();
  assert.equal(box.sent.length, 0, 'ticked in the afternoon: from tomorrow');
  daily.plan(plan('15:00', { changed:true }));
  await daily.run();
  box.now = at('2026-12-26T15:00');
  await daily.run();
  assert.equal(box.sent.length, 1, 'moved to later today: today after all');
  box.now = at('2026-12-27T15:00');
  daily.plan({ on:false });
  await daily.run();
  assert.equal(box.sent.length, 1, 'off');
  box.allowed = false;
  daily.plan(plan());
  await daily.run();
  assert.equal(box.sent.length, 1, 'not logged in or Feishu not set up');
  assert.throws(() => daily.plan(plan('25:00')), /时间/);
  assert.throws(() => daily.plan({ on:true }), /时间/);
}

async function retries() {
  const box = lab('retries');
  const daily = box.start();
  box.now = at('2026-12-26T09:00');
  box.fail = failure('network', '连不上飞书');
  daily.plan(plan());
  await daily.run();
  assert.deepEqual([daily.status().status, daily.status().error], ['failed', '连不上飞书']);
  box.now = at('2026-12-26T09:05');
  await daily.run();
  assert.equal(box.sent.length, 1, 'not again within ten minutes');
  box.now = at('2026-12-26T12:00');
  await daily.run();
  assert.equal(box.sent.length, 2, 'offline all morning: still tried at noon');
  // It may have arrived: only while Feishu still knows the key.
  box.now = at('2026-12-26T12:10');
  box.fail = failure('timeout');
  await daily.run();
  box.now = at('2026-12-26T12:20');
  box.fail = failure('network');
  await daily.run();
  assert.equal(box.sent.length, 4);
  box.now = at('2026-12-26T13:00');
  box.fail = null;
  await daily.run();
  assert.equal(box.sent.length, 4, 'an hour after a timeout it is not repeated');
  box.now = at('2026-12-27T09:00');
  await daily.run();
  assert.equal(daily.status().status, 'sent', 'the next day starts afresh');

  // Stopped while sending: like a timeout.
  const cut = lab('cut');
  fs.writeFileSync(cut.file, JSON.stringify({ date:'2026-12-26', at:at('2026-12-26T09:00').toISOString(), status:'sending', unsureSince:at('2026-12-26T09:00').toISOString() }));
  cut.now = at('2026-12-26T11:00');
  const after = cut.start();
  after.plan(plan());
  await after.run();
  assert.equal(cut.sent.length, 0);

  const full = lab('missing-folder/full');
  full.now = at('2026-12-26T09:00');
  const noDisk = full.start();
  const log = console.error;
  console.error = () => {};
  noDisk.plan(plan());
  await noDisk.run();
  console.error = log;
  assert.equal(full.sent.length, 0, 'what cannot be written down is not sent');
}

async function message() {
  const cli = path.join(dir, 'fake-lark.js');
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require('fs'), args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args.includes('--content') && fs.existsSync(${JSON.stringify(path.join(dir, 'no-cards'))})) { console.error(JSON.stringify({ ok:false, error:{ type:'validation', message:'invalid card' } })); process.exit(1); }
console.log(JSON.stringify({ ok:true, data:{ message_id:'om_1' } }));
`, { mode:0o755 });
  process.env.TRADE_LARK_CLI = cli;
  const config = { configured:true, profile:'TEST_BOT', chatId:'oc_test123', chatName:'编的群' };
  const { sendDailyBrief } = createFeishuNotifier({ currentDatabase:() => null, feishuConfig:() => config, attachmentTargetFromUrl:() => '', resourcesDir:dir });
  const item = { ...brief('2026-12-26'), rows:[...brief('2026-12-26').rows, { icon:'💬', title:'该跟进 1 件', amount:'', lines:['**Sable** <at id=all></at> · 5 天没有新动态'] }] };
  await sendDailyBrief(item);
  const read = () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const value = (args, flag) => args[args.indexOf(flag) + 1];
  const [first] = read();
  assert.equal(value(first, '--chat-id'), 'oc_test123');
  assert.equal(value(first, '--msg-type'), 'interactive');
  const key = value(first, '--idempotency-key');
  assert.equal(key, 'trade-order-brief-2026-12-26');
  assert.ok(key.length <= 50, 'Feishu takes a key of at most 50 characters');
  const card = JSON.parse(value(first, '--content'));
  assert.equal(card.header.title.content, item.title);
  assert.deepEqual(card.elements.map(element => element.tag), ['div', 'hr', 'div']);
  assert.equal(card.elements[0].text.content, '💵 **要收的钱 1 笔 · $2,575**\nHarbor Hair $2,575 USD');
  assert.equal(card.elements[2].text.content, '💬 **该跟进 1 件**\n\\*\\*Sable\\*\\* ＜at id=all＞＜/at＞ · 5 天没有新动态', 'what a customer is called stays plain text');

  fs.writeFileSync(path.join(dir, 'no-cards'), '');
  await sendDailyBrief(item);
  const [, tried, plain] = read();
  assert.ok(tried.includes('--content'));
  assert.equal(value(plain, '--idempotency-key'), key);
  assert.match(value(plain, '--markdown'), /^\*\*今天要做的 · 2026-12-26\*\*\n\n💵 \*\*要收的钱 1 笔/);
  config.configured = false;
  await assert.rejects(() => sendDailyBrief(item), error => error.larkKind === 'config');
  assert.equal(read().length, 3);

  // The real server: the page hands over the plan, the server sends it and says so.
  fs.writeFileSync(path.join(dir, 'feishu-settings.json'), JSON.stringify({ profile:'TEST_BOT', chatName:'编的群', chatId:'oc_test123' }), { mode:0o600 });
  const port = freePortSync();
  const child = spawn(process.execPath, [path.join(root, 'mac-app', 'server.js')], {
    cwd:root, stdio:'ignore',
    env:{ ...process.env, TRADE_APP_PORT:String(port), TRADE_APP_DATA_DIR:dir, TRADE_API_TOKEN:'daily-brief-test', TRADE_APP_NO_OPEN:'1', TRADE_LARK_CLI:cli }
  });
  try {
    const request = async body => {
      const res = await fetch(`http://127.0.0.1:${port}/api/daily-brief`, { method:body ? 'POST' : 'GET', headers:{ Authorization:'Bearer daily-brief-test', 'Content-Type':'application/json' }, body:body && JSON.stringify(body) });
      return { code:res.status, ...await res.json() };
    };
    const until = async (read, wanted, what) => {
      for (let tries = 0; tries < 200; tries += 1) {
        if (await read().catch(() => null) === wanted) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail(what);
    };
    await until(async () => (await request()).ok, true, 'the server did not start');
    const day = offset => { const date = new Date(); date.setDate(date.getDate() + offset); return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-'); };
    assert.equal((await request({ on:true, time:'9 点' })).code, 400);
    await request({ on:true, time:'00:00', briefs:[brief(day(0)), brief(day(1))] });
    await until(async () => (await request()).status, 'sent', 'the brief was not sent');
    assert.match(value(read().at(-1), '--idempotency-key'), /^trade-order-brief-\d{4}-\d{2}-\d{2}$/);
  } finally {
    child.kill();
    await new Promise(resolve => (child.exitCode === null && child.signalCode === null ? child.once('exit', resolve) : resolve()));
  }
}

(async () => {
  try {
    await schedule();
    await changes();
    await retries();
    await message();
    console.log('Daily brief test passed.');
  } finally {
    fs.rmSync(dir, { recursive:true, force:true });
  }
})().catch(error => { console.error(error); process.exit(1); });
