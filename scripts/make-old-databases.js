#!/usr/bin/env node
// Makes scripts/fixtures/old-databases/<version>.sql: what the server of an earlier release leaves behind, one file for every
// version of the tables there has been since orders went into SQLite. scripts/server-diff.js (scenario "old versions") opens
// each of them with both servers. The files are kept in Git, so this only has to run when the tables change again:
//   git fetch --unshallow --tags; node scripts/make-old-databases.js [version …]      (default: those without a file)
// A new version of the tables gets its line below once it is released. All values are made up.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { freePortSync } = require('./helpers/free-port');
const { folder } = require('./helpers/old-databases');

// The first release with each version of the tables, or the commit where there is no release of it.
const versions = {
  'v3.85':'1f68ca4', 'v3.89':'', 'v3.93':'', 'v3.108':'', 'v3.111':'', 'v3.129':'', 'v3.134':'', 'v3.147':'', 'v3.203':'', 'v3.209':'',
  'v3.215-costs':'163b3cc', 'v3.216':'', 'v3.217':'', 'v3.222':'', 'v3.230':'', 'v3.231':'', 'v3.250':''
};
const root = path.join(__dirname, '..');
const token = 'old-databases-test-token-0123456789';

const order = (id, num, client, more = {}) => ({
  id, num, client, country:'🇺🇸 美国 United States', currency:'USD', stage:'production', orderType:'定金订单', orderMonth:'2026-05', amount:1000, paidAmount:300, depositAmount:300,
  createdAt:'2026-05-03', updated:'2026-05-04 10:20', logs:[{ time:'2026-05-03 10:00', text:'新建订单' }], attachments:[], ...more
});
const data = {
  orders:[
    order('o1', 'K26050101', 'Alice Baker', { attachments:[{ name:'pay.png', fileUrl:'/attachments/o1/pay.png', time:'2026-05-03 10:00' }] }),
    order('o2', 'K26050102', 'Bob Lee', { stage:'shipment', trackingNumber:'1234567890', carrier:'DHL', amount:99.995, paidAmount:99.995 }),
    order('o3', '', 'No Profile', { isDraft:true, amount:0, paidAmount:0 })
  ],
  trashOrders:[order('o4', 'K26040101', 'Bob Lee')],
  deletedOrders:[order('o5', 'K26030101', 'Bob Lee')],
  customers:{ 'Alice Baker':{ client:'Alice Baker', country:'US', email:'alice@example.com', phone:'+1 555 010 0100' }, 'Bob Lee':{ client:'Bob Lee', phone:'15550100200' }, 'Zoë Ünal':{ client:'Zoë Ünal', note:'İstanbul' } },
  trackingLookups:[{ id:'look1', trackingNumber:'1234567890', carrier:'DHL', checkedAt:'2026-05-05 09:00' }],
  doneTasks:{ 'follow:o1':true }, paymentMethods:['自定义收款A']
};

// What each version is asked. A route it does not know yet is passed over; a value it does not take is printed.
const renewal = (number, more) => ['/api/subscriptions/save', { item:{ id:`sub-fixed-000${number}`, name:`Renewal ${number}`, amount:12.34, currency:'USD', cycleMonths:1, cycleUnit:'month', cycleCount:1, startDate:'2026-01-31', category:'工具效率', color:'#336699', status:'active', ...more } }];
const cost = (number, more) => ['/api/costs/save', { book:'platform', item:{ id:`cost-fixed-000${number}`, kind:'base', per:'total', name:`Cost ${number}`, amount:29800, startsOn:'2026-01-01', endsOn:'2026-12-31', ...more } }];
const task = (number, more) => ['/api/my-tasks/save', { task:{ id:`task-fixed-000${number}`, title:`Task ${number}`, ...more } }];
const requests = [
  renewal(1, {}),
  renewal(2, { currency:'CNY', cycleMonths:12, cycleCount:12, category:'AI', paymentMethod:'支付宝', provider:'P', autoRenew:false, note:'n', extra:{ b:1, 10:2 } }),
  renewal(3, { status:'cancelled', endsOn:'2026-03-31', priceChanges:[{ from:'2026-02-28', amount:9.99 }] }),
  renewal(4, { currency:'TRY', terms:[{ startDate:'2026-01-01', until:'2026-01-31', amount:5, currency:'USD', cycleUnit:'day', cycleCount:30, category:'AI' }] }),
  ['/api/subscriptions/rate', { usdCnyRate:7.1 }],
  ['/api/subscriptions/wallet', { method:'支付宝', balance:12.5, currency:'CNY', asOf:'2026-05-01' }],
  ['/api/alibaba-costs/save', { item:cost(1, {})[1].item }],
  ['/api/alibaba-costs/ad', { month:'2026-03', amount:1234.5 }],
  cost(1, {}), cost(2, { kind:'top', name:'顶展', auctionOn:'2026-01-05', clicks:120 }),
  ['/api/costs/save', { book:'company', item:{ ...cost(3, {})[1].item, kind:'rent', per:'month' } }],
  ['/api/costs/month', { book:'platform', kind:'ad', month:'2026-03', amount:1234.5 }],
  task(1, { dueOn:'2026-01-31' }), task(2, { status:'done', category:'工作', note:'n' }), task(3, { dueOn:'2026-02-28', dueTime:'09:30', repeat:'monthly', priority:3, subtasks:[{ id:'step-0001', title:'一', done:true }] }),
  ['/api/laicai-sync/switch', { on:true }]
];

function askHost(dir, env, action, payload) {
  const bytes = Buffer.from(JSON.stringify({ action, payload }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  const { stdout } = spawnSync(process.execPath, [path.join(dir, 'mac-app/whatsapp-native-host.js')], { env, input:Buffer.concat([length, bytes]) });
  return stdout.length > 4 ? JSON.parse(stdout.subarray(4)) : {};
}

// The database as SQL text: the tables as they were made, then every row.
function dump(file) {
  const db = new DatabaseSync(file);
  try {
    const objects = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type DESC, name").all();
    const quote = name => `"${name.replaceAll('"', '""')}"`;
    const rows = objects.filter(({ type }) => type === 'table').flatMap(({ name }) => {
      const columns = db.prepare(`PRAGMA table_info(${quote(name)})`).all().map(column => column.name);
      return db.prepare(`SELECT ${columns.map((column, at) => `quote(${quote(column)}) AS c${at}`).join(', ')} FROM ${quote(name)} ORDER BY rowid`).all()
        .map(row => `INSERT INTO ${quote(name)} VALUES(${Object.values(row).join(', ')});`);
    });
    return `${[...objects.map(({ sql }) => `${sql};`), ...rows].join('\n')}\n`;
  } finally { db.close(); }
}

async function make(version) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'old-database-'));
  const [app, dir] = [path.join(work, 'app'), path.join(work, 'data')];
  for (const name of [app, dir]) fs.mkdirSync(name);
  execFileSync('tar', ['x', '-C', app], { input:execFileSync('git', ['archive', versions[version] || version, 'mac-app', 'trade-order-system.html', 'trade-order-data.json'], { cwd:root, maxBuffer:1e9 }) });
  fs.mkdirSync(path.join(dir, 'attachments/o1'), { recursive:true });
  fs.writeFileSync(path.join(dir, 'attachments/o1/pay.png'), 'pay-bytes');
  const port = freePortSync();
  // No proxy leads out: the order sync that gets switched on has nobody to talk to, and no company login.
  const env = { PATH:process.env.PATH, HOME:work, TZ:'Asia/Shanghai', TRADE_APP_PORT:String(port), TRADE_APP_DATA_DIR:dir, TRADE_API_TOKEN:token, TRADE_APP_NO_OPEN:'1', TRADE_LAICAI_URL:'http://127.0.0.1:9' };
  const child = spawn(process.execPath, [path.join(app, 'mac-app/server.js')], { env, stdio:'ignore' });
  const ask = async (route, body) => {
    const answer = await fetch(`http://127.0.0.1:${port}${route}`, { method:body ? 'POST' : 'GET', headers:{ Authorization:`Bearer ${token}`, ...(body ? { 'Content-Type':'application/json' } : {}) }, ...(body ? { body:JSON.stringify(body) } : {}) });
    const text = await answer.text();
    let json = {};
    try { json = JSON.parse(text); } catch (_) { /* a page */ }
    if (!answer.ok && answer.status !== 404) console.log(`  ${version} ${route} ${body?.item?.id || body?.task?.id || ''}: ${answer.status} ${json.error || json.message || text.slice(0, 80)}`);
    return json;
  };
  try {
    for (let tries = 0; ; tries++) {
      try { await ask('/api/health'); break; } catch (error) { if (tries > 100) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    const { revision } = await ask('/api/data');
    await ask('/api/save', { state:{ app:'trade-order-system', version:'1', data }, baseRevision:revision });
    for (const [route, body] of requests) await ask(route, body);
    for (const route of ['/api/ai-usage', '/api/subscriptions', '/api/costs', '/api/my-tasks', '/api/laicai-sync']) await ask(route);
    const chat = { account:'me@c.us', chatId:'15550100100@c.us' };
    const bound = askHost(app, env, 'bind', { ...chat, customer:'Alice Baker', title:'Alice' });
    const synced = askHost(app, env, 'sync', { ...chat, messages:[{ id:'m1', direction:'in', kind:'text', text:'hello', timestamp:'10:00' }] });
    if (!bound.ok || !synced.ok) console.log(`  ${version} WhatsApp: ${JSON.stringify([bound, synced])}`);
  } finally {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
  }
  const db = new DatabaseSync(path.join(dir, 'trade-order-system.sqlite'));
  db.exec("INSERT INTO notification_deliveries(order_id, status, idempotency_key, sent_at, message_id) VALUES('o1', 'sent', 'key-1', '2026-05-04T00:00:00.000Z', 'om_1')");
  db.close();
  fs.mkdirSync(folder, { recursive:true });
  fs.writeFileSync(path.join(folder, `${version}.sql`), dump(path.join(dir, 'trade-order-system.sqlite')));
  fs.rmSync(work, { recursive:true, force:true });
  console.log(`${version} written`);
}

async function main() {
  const wanted = process.argv.slice(2);
  const unknown = wanted.filter(version => !(version in versions));
  if (unknown.length) throw new Error(`not in the list: ${unknown.join(', ')}`);
  for (const version of wanted.length ? wanted : Object.keys(versions).filter(name => !fs.existsSync(path.join(folder, `${name}.sql`)))) await make(version);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
