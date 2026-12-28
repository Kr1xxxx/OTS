// The scripts scripts/server-diff.js runs against two servers. Each one starts both on the same data folder (`seed`),
// sends the same requests (`run`, with the methods of Pair in server-diff.js) and stops them; what differs is reported.
// All values are made up. A new route of server.js needs a request here: test-server-diff.js says which one is missing.
//
// Values the server chose (ids, times, revisions) are different on the two sides, so a request that needs one is a
// function of the side: side.last is that side's latest answer, side.values what the script put aside.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { certificates, localStamp, serverRoutes, sleep } = require('./server-diff');
const { oldVersions, writeOldDatabase } = require('./old-databases');
const { startLaicai } = require('./laicai-stand-in');
const { requireJsonContentType } = require('../../mac-app/request-guard');

const hour = 60 * 60 * 1000;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image = `data:image/png;base64,${png}`;
const write = (dir, name, content, mode) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive:true });
  fs.writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  if (mode) fs.chmodSync(file, mode);
  return file;
};
const age = (file, ms) => { const at = new Date(Date.now() - ms); fs.utimesSync(file, at, at); };
const later = days => localStamp(new Date(Date.now() + days * 24 * hour)).replace(/^(\d{4})(\d\d)(\d\d).*/, '$1-$2-$3');

const order = (id, num, client, more = {}) => ({
  id, num, client, country:'🇺🇸 美国 United States', currency:'USD', stage:'production', orderType:'定金订单', orderMonth:'2026-11', amount:1000, paidAmount:300,
  createdAt:'2026-11-03', updated:'2026-11-04 10:20', logs:[], attachments:[], shipments:[], ...more
});
const shop = () => ({
  orders:[
    order('o1', 'K26110101', 'Alice Baker', { customerId:'cust-alice', attachments:[{ name:'pay.png', fileUrl:'/attachments/o1/pay.png', thumbUrl:'/attachments/o1/pay-thumb.png', time:'2026-11-03 10:00' }] }),
    order('o2', 'K26110102', 'Bob Lee', { customerId:'cust-bob', stage:'shipment', trackingNumber:'1234567890', carrier:'DHL', amount:99.995, paidAmount:'99.995' }),
    order('o3', '', 'No Profile', { isDraft:true, amount:'' })
  ],
  trashOrders:[order('o4', 'K26100101', 'Bob Lee', { customerId:'cust-bob' })],
  deletedOrders:[order('o5', 'K26090101', 'Bob Lee', { customerId:'cust-bob' })],
  customers:{
    'Alice Baker':{ client:'Alice Baker', id:'cust-alice', country:'US', email:'alice@example.com', contact:'Alice', updated:'2026-11-01', phone:'+1 555 010 0100', phones:['+1 555 010 0100', '0044 20 7946 0000'] },
    'Bob Lee':{ client:'Bob Lee', id:'cust-bob', phone:'15550100200' },
    'Zoë Ünal':{ client:'Zoë Ünal', id:'cust-zoe', note:'İstanbul' }
  },
  trackingLookups:[{ id:'look1', trackingNumber:'1234567890', carrier:'DHL', checkedAt:'2026-11-05 09:00' }, { trackingNumber:'987654321012' }],
  doneTasks:{ 10:true, 2:'b', b:1 }, paymentMethods:['自定义收款A'], profitSettings:{ rate:7.1 }
});
const file = (data, more = {}) => ({ app:'trade-order-system', version:'1', exportedAt:'2026-11-05T00:00:00.000Z', data, ...more });
const seedShop = dir => {
  write(dir, 'trade-order-data.json', file(shop()));
  write(dir, 'attachments/o1/pay.png', 'pay-bytes');
  write(dir, 'attachments/o1/pay-thumb.png', 'thumb');
  age(write(dir, 'attachments/gone/old.png', 'nobody uses this'), 48 * hour);
  write(dir, 'attachments/gone/new.png', 'nobody uses this yet');
};

// Saves what `change` makes of this side's current data.
async function save(pair, change = data => data, more = {}, options = {}) {
  await pair.get('/api/data', { quiet:true });
  return pair.post('/api/save', side => {
    const { revision, ...payload } = JSON.parse(JSON.stringify(side.last));
    const changed = change(payload.data, side) ?? payload.data;
    return { state:{ ...payload, data:changed }, baseRevision:revision, ...more };
  }, options);
}
const readAll = async pair => { for (const route of ['/api/data', '/api/revision', '/api/health']) await pair.get(route); };

// ---- lark-cli: writes down how it was called and answers with what the script put into lark/reply ----
const larkStub = `#!/bin/sh
{ for value in "$@"; do printf '%s\\n' "$value"; done; pwd; env | grep -v '^PWD=\\|^SHLVL=\\|^_=\\|^OLDPWD=' | sort; echo ----; } >> "$LARK_STUB/calls"
[ -f "$LARK_STUB/stdout" ] && cat "$LARK_STUB/stdout"
[ -f "$LARK_STUB/stderr" ] && cat "$LARK_STUB/stderr" >&2
[ -f "$LARK_STUB/sleep" ] && sleep 5
exit "$(cat "$LARK_STUB/code" 2>/dev/null || echo 0)"
`;
const larkEnv = { TRADE_LARK_CLI:side => path.join(side.home, 'lark', 'lark-cli'), LARK_STUB:side => path.join(side.home, 'lark'), OTS_LARK_TIMEOUT_MS:'1500' };
const lark = pair => {
  const set = ({ stdout = '', stderr = '', code = 0, hang = false }) => pair.sides.forEach(side => {
    for (const [name, content] of [['stdout', stdout], ['stderr', stderr], ['code', String(code)]]) write(side.home, `lark/${name}`, content);
    if (hang) write(side.home, 'lark/sleep', ''); else fs.rmSync(path.join(side.home, 'lark', 'sleep'), { force:true });
  });
  pair.sides.forEach(side => write(side.home, 'lark/lark-cli', larkStub, 0o755));
  set({ stdout:'{"ok":true,"data":{}}' });
  return set;
};
const feishuFile = { profile:'OTS_TEST_BOT', chatName:'测试群', chatId:'oc_testtarget123' };

const scenarios = [];
const scenario = (name, about, options) => scenarios.push({ name, about, ...options });

scenario('guard', 'what is checked before a route runs, and requests no page would send', {
  seed:seedShop,
  async run(pair) {
    await pair.get('/api/health');
    await pair.get('/api/health', { auth:false });
    await pair.get(`/api/health?challenge=${'0a'.repeat(16)}`, { auth:false });
    await pair.get('/api/health?challenge=XYZ', { auth:false });
    for (const headers of [{ Host:'attacker.example' }, { Host:'127.0.0.1' }, { Origin:'https://attacker.example' }, { 'Sec-Fetch-Site':'cross-site' }, { 'Sec-Fetch-Site':'same-site' }, { 'Sec-Fetch-Site':'\u00a0Cross-Site ' }, { 'Sec-Fetch-Site':'same-origin' }]) {
      await pair.get('/api/revision', { headers, label:`GET /api/revision with ${JSON.stringify(headers)}` });
    }
    await pair.get('/api/revision', { headers:side => ({ Origin:`http://LOCALHOST:${side.port}`, Host:`LocalHost:${side.port}` }) });
    for (const headers of [{}, { Authorization:'Bearer wrong' }, { Authorization:'Basic abc' }, { Authorization:'bearer   server-diff-token-0123456789abcdef  ' }, { 'X-Trade-Token':'server-diff-token-0123456789abcdef' }, { 'X-Trade-Token':'no', Authorization:'Bearer server-diff-token-0123456789abcdef' }]) {
      await pair.get('/api/revision', { auth:false, headers, label:`GET /api/revision with ${JSON.stringify(headers)}` });
    }
    await pair.get('/', { auth:false });
    await pair.get('/trade-order-system.html?token=wrong', { auth:false });
    await pair.get('/?token=server-diff-token-0123456789abcdef&a=1&b=%E4%B8%AD%20x&a=2&token=again', { auth:false });
    const cookie = {};
    for (const side of pair.sides) cookie[side.name] = await new Promise((resolve, reject) => require('node:http').get({ host:'127.0.0.1', port:side.port, path:'/?token=server-diff-token-0123456789abcdef' }, res => { res.resume(); resolve(res.headers['set-cookie'][0].split(';')[0]); }).on('error', reject));
    const withCookie = side => ({ Cookie:`other=1; ${cookie[side.name]}` });
    await pair.get('/', { auth:false, headers:withCookie });
    await pair.get('/trade-order-system.html', { auth:false, headers:withCookie });
    await pair.get('/attachments/o1/pay.png', { auth:false, headers:withCookie });
    for (const target of ['/api/data', '/api/revision', '/api/none']) await pair.get(target, { auth:false, headers:withCookie });
    await pair.get('/attachments/o1/pay.png', { auth:false, headers:{ Cookie:'trade_api_session=%E0%A4%A' } });
    for (const target of ['o1/pay.png', 'o1/none.png', 'o1', '', '%2e%2e/trade-order-data.json', '..%2ftrade-order-data.json', 'o1/%E0%A4%A', 'o1%2Fpay.png', 'o1//pay.png', 'o1/pay.png?x=1']) await pair.get(`/attachments/${target}`);
    for (const target of ['/api/none', '/none', '/favicon.ico', '/api/data/', '//api/data', '///api/data', '////127.0.0.1/api/revision', '//', '///', '/api/../api/revision', '/API/revision', '/api/revision?x', '/api/revision#x', '/api/rev%69sion']) await pair.get(target);
    for (const method of ['HEAD', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) await pair.request({ method, path:'/api/data' });
    await pair.post('/api/revision');
    await pair.get('/api/save');
    // Bodies: not JSON, not an object, too deep, too long, the wrong type.
    for (const body of ['', '   ', '{', 'null', '[]', '1', '"x"', '{"a":1,}', '\ufeff{}', '{"set":{"theme":"dark"}} x', `${'{"a":'.repeat(64)}1${'}'.repeat(64)}`, `${'{"a":'.repeat(63)}{}${'}'.repeat(63)}`, `${'{"a":'.repeat(64)}{}${'}'.repeat(64)}`, `${'[['.repeat(4000)}`]) {
      await pair.post('/api/ui-prefs', body, { label:`POST /api/ui-prefs with ${body.slice(0, 40)}` });
    }
    for (const type of ['text/plain', 'application/json; charset=gbk', 'APPLICATION/JSON', '']) await pair.post('/api/ui-prefs', { set:{} }, { headers:{ 'Content-Type':type }, label:`POST /api/ui-prefs as ${type}` });
    for (const [, route] of requireJsonContentType.toString().matchAll(/'(\/api\/[^']+)'/g)) await pair.post(route, 'x', { headers:{ 'Content-Type':'text/plain' } });
    // No body at all: some routes take it for an empty one. Left out: what makes a backup or starts a program of macOS.
    for (const route of serverRoutes().filter(route => route.startsWith('POST ') && !/backup-before-change|manual-backup|open-data-folder|choose-backup-folder/.test(route))) {
      for (const body of ['', ' \n', '[]']) await pair.post(route.slice(5), body, { label:`${route} with ${JSON.stringify(body)}`, inPassing:true });
    }
    await pair.post('/api/manual-backup', 'anything', { headers:{ 'Content-Type':'text/plain' }, fresh:true });
    await pair.post('/api/ui-prefs', JSON.stringify({ set:{ a:'x'.repeat(1024 * 1024) } }), { label:'POST /api/ui-prefs over 1 MB' });
    await pair.post('/api/ui-prefs', Buffer.from('7b22736574223a7b2261223a22ff80227d7d', 'hex'), { label:'POST /api/ui-prefs with broken UTF-8' });
    // Preferences go into the page; the page is compared with every character HTML cares about in it.
    await pair.post('/api/ui-prefs', { set:{ theme:'dark', 'a-1':'<b> & "quotes" $& $1 \u2028 中文 \ud83d', gone:null } });
    await pair.post('/api/ui-prefs', '{"set":{"10":"ten","2":"two","b":"x"}}');
    for (const set of [null, [], 'x', { Bad:'x' }, { a:1 }, { a:'x'.repeat(256 * 1024 + 1) }, Object.fromEntries(Array.from({ length:33 }, (_, index) => [`k${index}`, 'v']))]) await pair.post('/api/ui-prefs', { set });
    await pair.get('/');
    await pair.raw('GET /api/revision HTTP/1.1\r\nHost: 127.0.0.1:<port>\r\nAuthorization: Bearer <token>\r\n\r\nGET /api/none HTTP/1.1\r\nHost: 127.0.0.1:<port>\r\nAuthorization: Bearer <token>\r\nConnection: close\r\n\r\n', 'two requests in one packet');
    await pair.raw('GET /api/revision HTTP/1.0\r\nHost: 127.0.0.1:<port>\r\nAuthorization: Bearer <token>\r\n\r\n', 'HTTP/1.0');
    await pair.raw('GET /api/revision HTTP/1.1\r\nAuthorization: Bearer <token>\r\n\r\n', 'no Host');
    await pair.raw('nonsense\r\n\r\n', 'not HTTP');
    await pair.raw('GET http://127.0.0.1:<port>/api/revision HTTP/1.1\r\nHost: 127.0.0.1:<port>\r\nAuthorization: Bearer <token>\r\nConnection: close\r\n\r\n', 'a whole address in the request line');
    await pair.raw('POST /api/ui-prefs HTTP/1.1\r\nHost: 127.0.0.1:<port>\r\nAuthorization: Bearer <token>\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\n{"set\r\n9\r\n":{"c":"d\r\n4\r\n"}} \r\n0\r\n\r\n', 'a body in chunks');
    // Each limit from both sides: one byte over is refused at once, right on it the server waits for the body.
    await Promise.all([['ui-prefs', 1], ['save', 16], ['export-file', 64], ['attachments', 96]].flatMap(([route, megabytes]) => [0, 1].map(over => pair.raw(
      `POST /api/${route} HTTP/1.1\r\nHost: 127.0.0.1:<port>\r\nAuthorization: Bearer <token>\r\nContent-Type: application/json\r\nContent-Length: ${megabytes * 1024 * 1024 + over}\r\nConnection: close\r\n\r\n`, `${route} with ${megabytes} MB and ${over} bytes`))));
    await pair.raw('POST /api/ui-prefs HTTP/1.1\r\nHost: 127.0.0.1:<port>\r\nAuthorization: Bearer <token>\r\nContent-Type: application/json\r\nContent-Length: 99999999\r\nConnection: close\r\n\r\n', 'a length over the limit');
    await pair.raw('POST /api/ui-prefs HTTP/1.1\r\nHost: 127.0.0.1:<port>\r\nAuthorization: Bearer <token>\r\nContent-Type: application/json\r\nExpect: 100-continue\r\nContent-Length: 10\r\nConnection: close\r\n\r\n{"set":{}}', 'Expect: 100-continue');
    await readAll(pair);
  }
});

scenario('save', 'the state: first import, saving, conflicts, wrong data, renames and merges', {
  seed:seedShop,
  async run(pair) {
    await readAll(pair);
    await pair.snapshot('the first start');
    await save(pair);
    await save(pair, data => { data.orders[0].amount = 1234.5; data.orders.reverse(); data.newKey = { deep:[1, null, 'x'] }; delete data.paymentMethods; });
    await pair.post('/api/save', side => ({ state:{ data:side.last?.data || { orders:[] } } }));
    for (const baseRevision of [0, '2', 99, -1, 1.5, 'x', null, true, [2], 1e21]) await pair.post('/api/save', { state:{ data:{ orders:[] } }, baseRevision }, { label:`save on revision ${baseRevision}` });
    // The same save sent twice, and once more after another one.
    for (const baseRevision of [0, 99, null]) for (const outer of [{}, { baseRevision:null }]) await pair.post('/api/save', { state:{ data:{ orders:[] }, baseRevision }, ...outer }, { label:`save on revision ${baseRevision} of the state itself${'baseRevision' in outer ? ', null around it' : ''}` });
    await pair.post('/api/save', { data:{ orders:[] }, baseRevision:null }, { label:'save on revision null, nothing around it' });
    const twice = side => ({ state:{ data:side.values.data }, baseRevision:side.values.revision, saveId:'save-0001-abc' });
    await pair.get('/api/data');
    pair.sides.forEach(side => { side.values.data = side.last.data; side.values.revision = side.last.revision; });
    await pair.post('/api/save', twice);
    await pair.post('/api/save', twice);
    await save(pair, () => undefined, { saveId:'bad id!' });
    await pair.post('/api/save', twice);
    // The state may also come without the envelope.
    await pair.get('/api/data', { quiet:true });
    await pair.post('/api/save', side => ({ ...side.last, baseRevision:side.last.revision }));
    await pair.get('/api/data', { quiet:true });
    await pair.post('/api/save', side => ({ ...side.last.data, baseRevision:side.last.revision }));
    await pair.get('/api/data');

    // Numbers and text the way JavaScript reads and writes them.
    const odd = '{"zeta":1,"10":"ten","2":"two","01":"text key","n":[5.0,1e21,1e-7,-0,0.1,123456789012345680000,1.7976931348623157e308,5e-324,1e400,9007199254740993],"s":"\\ud83d \\ud83d\\ude00 \\u2028 \\u0000 \\u001f / \\/ \\u007f é","dup":1,"dup":2,"e":{},"a":[]}';
    await save(pair, data => { data.oddities = JSON.parse(odd); data.orders[0].odd = JSON.parse(odd); data.customers['Alice Baker'].odd = JSON.parse(odd); });
    await pair.get('/api/data', { quiet:true });
    await pair.post('/api/save', side => JSON.stringify({ state:{ data:side.last.data }, baseRevision:side.last.revision }).replace('"oddities":', `"raw":${odd},"oddities":`), { label:'save with a hand-written number in it' });
    await pair.get('/api/data');
    for (const amount of ['1,200', '$5', ' 12.5 ', '0x10', '1e3', '', null, true, [], [7], {}, 'Infinity', '-5', '12.', '.5', '1_000', '５']) {
      await save(pair, data => { data.orders[0].amount = amount; }, {}, { label:`save with the amount ${JSON.stringify(amount)}` });
    }
    await save(pair, data => { data.orders[0].amount = 1000; data.orders[1].paidAmount = { a:'中'.repeat(60) }; });
    for (const change of [
      data => { data.orders[0].id = ''; }, data => { data.orders[0].id = '  o2 '; }, data => { data.orders[0].id = 12.0; }, data => { data.orders[0].num = data.orders[1].num; }, data => { data.orders.push(null); },
      data => { data.orders[0].num = 2 ** 63; }, data => { data.orders[0].num = data.trashOrders[0].num; }, data => { data.trackingLookups = [{ id:'x' }, { id:'x' }]; }, data => { data.trackingLookups = [null, 5, { trackingNumber:7 }]; },
      data => { data.orders = 'x'; }, data => { delete data.orders; }, data => { data.customers = []; }, data => { data.trashOrders = null; }, data => { data.customers['Alice Baker'] = 'text'; }, data => { data.customers[''] = { client:'' }; }
    ]) await save(pair, change, {}, { label:`save where ${String(change).slice(0, 90)}` });
    await pair.get('/api/data', { quiet:true });
    await pair.post('/api/save', side => JSON.stringify({ state:{ data:side.last.data }, baseRevision:side.last.revision }).replace('"customers":{', '"customers":{"__proto__":{"client":"x"},'), { label:'save with a customer called __proto__' });
    await pair.get('/api/data');
    // Order numbers that change hands, unsafe links, orders moving between the lists.
    await save(pair, data => { const [a, b] = data.orders; [a.num, b.num] = [b.num, a.num]; data.trashOrders.push(data.orders.pop()); });
    await save(pair, data => { data.orders[0].attachments = ['javascript:alert(1)', ' \u0001JavaScript :x', 'data:image/png;base64,AA', 'data:text/html,x', 'data :image/svg+xml,x', 'file:///etc', 'https://example.com/a', '发票在邮箱里', 7].map(link => ({ link, fileUrl:link, thumbUrl:link })); });
    await pair.get('/api/data');

    // Who is who: renames by id, renames without an id, splits, merges and their undo, deletions.
    await save(pair, data => Object.assign(data, shop()));
    await pair.host('bind', { account:'me', chatId:'15550100100@c.us', customer:'Alice Baker', title:'Alice' });
    await pair.host('bind', { account:'me', chatId:'15550100200@c.us', customer:'Bob Lee', title:'Bob' });
    await pair.host('bind', { account:'me', chatId:'15550100201@c.us', customer:'Bob Lee' });
    const rename = (from, to) => data => {
      data.customers = Object.fromEntries(Object.entries(data.customers).map(([name, profile]) => (name === from ? [to, { ...profile, client:to }] : [name, profile])));
      for (const list of [data.orders, data.trashOrders, data.deletedOrders]) list.forEach(item => { if (item?.client === from) item.client = to; });
    };
    await save(pair, rename('Alice Baker', 'Alice B.'));
    await pair.get('/api/whatsapp/messages?customer=Alice%20B.');
    await save(pair, data => { delete data.customers['Bob Lee'].id; rename('Bob Lee', 'Robert Lee')(data); });
    await save(pair, data => { data.customers.Third = { client:'Third' }; data.orders[0].client = 'Third'; });
    await save(pair, data => { delete data.customers['Robert Lee']; for (const list of [data.orders, data.trashOrders, data.deletedOrders]) list.forEach(item => { if (item.client === 'Robert Lee') item.client = 'Third'; }); },
      { customerMoves:[{ id:'merge-1', from:'Robert Lee', to:'Third' }, { from:'Third', to:'Third' }, null, { from:'x', to:'Nobody' }], customerDeletes:['Zoë Ünal', 5] });
    await save(pair, data => { data.customers['Robert Lee'] = { client:'Robert Lee' }; }, { customerMoves:[{ id:'undo-1', from:'Third', to:'Robert Lee', chats:[{ account:'me', chatId:'15550100200@c.us' }, { account:'me' }, null] }] });
    await save(pair, data => { delete data.customers['Zoë Ünal']; data.customers.New = { client:'New' }; }, { customerDeletes:['Zoë Ünal'] });
    await save(pair, data => { delete data.customers.New; data.customers.Newer = { client:'Newer' }; }, { customerInference:false });
    // The profile goes and a new one comes, but the order stays with the old name: not a rename. An order without a client.
    await save(pair, data => { delete data.customers.Third; data.customers.Fourth = { client:'Fourth' }; });
    await pair.get('/api/whatsapp/messages?customer=Third');
    await pair.get('/api/whatsapp/messages?customer=Fourth');
    await save(pair, data => { data.orders[0].client = ''; });
    await save(pair, data => { data.orders[0].client = 'Fourth'; });
    for (const num of ['9'.repeat(61), '', '😀'.repeat(31)]) await save(pair, data => { data.orders[0].num = num; data.orders[0].amount = 'x'; }, {}, { label:`save a wrong amount in the order ${num}` });
    await pair.snapshot('renames and merges');
    await pair.restart();
    await readAll(pair);
    await pair.restart({ signal:'SIGKILL' });
    await readAll(pair);
  }
});

scenario('backups', 'pictures, backups, previews, restoring, exports, disk usage', {
  seed:seedShop,
  env:{ TRADE_ATTACHMENT_CLEANUP_DELAY_MS:'50', TRADE_ATTACHMENT_CLEANUP_GAP_MS:'0' },
  async run(pair) {
    const now = Date.now();
    pair.files(dir => {
      // Another Mac's backup, older ones of every kind to rotate, files that are not ours, a half-made backup.
      const old = (hours, end) => { const at = new Date(now - hours * hour); age(write(dir, `backups/trade-order-data-${localStamp(at)}${end}`, `old backup ${end}`), hours * hour); };
      // The newest 30, then all of two days, one a day for 30 days, one a week for twelve weeks: some on both sides of each limit.
      for (let hours = 1.5; hours < 60; hours += 1.25) old(hours, '.sqlite');
      for (let hours = 60; hours < 34 * 24; hours += 9) old(hours, '.sqlite');
      for (let hours = 34 * 24; hours < 100 * 24; hours += 60) old(hours, '.sqlite');
      for (const days of [2, 30, 84, 90]) for (const minutes of [-10, 10]) for (const end of ['.sqlite', '-before-change.sqlite']) old(days * 24 + minutes / 60, end);
      for (let days = 80; days < 125; days += 2) old(days * 24, '-before-import.sqlite');
      for (const end of ['-2.sqlite', '-ffffff.sqlite', '-ffffff-before-reset.sqlite', '.json', '-before-restore-2.sqlite']) for (const days of [3, 40, 100]) old(days * 24, end);
      write(dir, 'backups/holiday.sqlite', 'not a backup');
      age(write(dir, 'backups/trade-order-data-20260101-000000.sqlite.partial', 'half'), 3 * hour);
      write(dir, 'backups/trade-order-data-20260102-000000.sqlite.partial', 'half, just now');
    });
    await pair.get('/api/backups');
    await pair.get('/api/backup-settings');
    await pair.get('/api/health');
    // Files in the folder that are not databases stop the check of who still uses a picture; without them it runs.
    await pair.post('/api/delete-attachments', { urls:['/attachments/gone/new.png'] });
    await pair.post('/api/manual-backup', {}, { fresh:true });
    await pair.snapshot('rotation');
    pair.files(dir => fs.readdirSync(path.join(dir, 'backups')).forEach(name => { const target = path.join(dir, 'backups', name); if (fs.statSync(target).isFile() && fs.readFileSync(target).subarray(0, 6).toString() !== 'SQLite') fs.rmSync(target); }));

    const picture = (more = {}) => ({ orderId:'o1', fileName:'照片 1.png', data:image, thumbData:image, thumbMimeType:'image/png', compressed:true, ...more });
    for (const more of [{}, {}, { thumbData:undefined, compressed:false }, { fileName:'../../etc/passwd', orderId:'../x' }, { fileName:'é ü.tar.png', orderId:' 中文 ' }, { fileName:'', orderId:'' }, { fileName:'...', orderId:'..' }, { fileName:'x'.repeat(120) },
      { data:'data:image/JPG;base64,AAAA\n BBBB', fileName:'a' }, { data:'data:image/webp;base64,AA=A' }, { data:'data:image/avif;base64,!!' }, { data:'data:image/gif;base64,AAAA' }, { data:'' }, { data:5 }, { thumbData:'x' }, { thumbMimeType:'image/unknown' }, { fileName:7, orderId:8 }]) {
      await pair.post('/api/attachments', picture(more), { label:`upload with ${JSON.stringify(more).slice(0, 80)}` });
    }
    for (const over of [0, 1]) await pair.post('/api/attachments', picture({ data:`data:image/png;base64,${Buffer.alloc(64 * 1024 * 1024 + over, 1).toString('base64')}`, orderId:'big' }), { label:`upload of 64 MB and ${over} bytes` });
    for (const over of [0, 1]) await pair.post('/api/attachments', picture({ thumbData:`data:image/png;base64,${Buffer.alloc(512 * 1024 + over, 1).toString('base64')}`, orderId:'big' }), { label:`upload with a small picture of 512 KB and ${over} bytes` });
    pair.files(dir => fs.rmSync(path.join(dir, 'attachments/big'), { recursive:true, force:true }));
    await pair.get('/attachments/o1/1.png');
    await pair.post('/api/check-attachments', { urls:['/attachments/o1/pay.png', '/attachments/o1/none.png', '/attachments/../x', 'https://example.com/attachments/o1/none.png', '', 5, '/attachments/%E0%A4%A', '/other'] });
    await pair.post('/api/check-attachments', { urls:'x' });
    await pair.post('/api/delete-attachments', { urls:['/attachments/o1/1.png', '/attachments/o1/pay.png', '/attachments/none', '/other', null] });
    await pair.post('/api/delete-attachments', { urls:'x' });
    // A picture replaced by its compressed copy disappears from the folder and from the backups that hold it.
    await save(pair, data => { data.orders.find(item => item.id === 'o1').attachments = [{ name:'pay.png', time:'2026-11-03 10:00', fileUrl:'/attachments/o1/1-2.png', compressed:true }, { name:'lost', fileUrl:'/attachments/o1/lost.png' }]; });
    await sleep(400);
    await pair.snapshot('the compressed copy');
    // A picture with other content under the same name is not taken from the backup before.
    pair.files(dir => fs.writeFileSync(path.join(dir, 'attachments/o1/1-2.png'), 'other bytes'));
    await pair.post('/api/manual-backup', {}, { fresh:true });
    await pair.snapshot('the changed picture');
    await pair.diskUsage();
    // One that cannot be copied stops the backup, and nothing half-made stays.
    pair.files(dir => { const target = path.join(dir, 'attachments/o1/1-2.png'); fs.renameSync(target, `${target}.kept`); fs.mkdirSync(target); });
    await pair.post('/api/manual-backup', {}, { fresh:true });
    await pair.snapshot('a picture that is a folder');
    // The same for the backup that comes with a save: the save itself holds.
    const lastBackup = change => pair.files(dir => { const meta = JSON.parse(fs.readFileSync(path.join(dir, 'backup-meta.json'), 'utf8')); write(dir, 'backup-meta.json', { ...meta, lastBackupAt:meta.lastBackupAt + change }); });
    lastBackup(-2 * hour);
    await pair.freshSecond();
    await save(pair, data => { data.orders[0].note = 'saved, not backed up'; });
    lastBackup(2 * hour);
    pair.files(dir => { const target = path.join(dir, 'attachments/o1/1-2.png'); fs.rmdirSync(target); fs.renameSync(`${target}.kept`, target); });
    for (const reason of ['import', 'nonsense', 7]) await pair.post('/api/backup-before-change', { reason }, { fresh:true });
    await pair.post('/api/backup-before-change', '', { fresh:true });
    await pair.get('/api/backups');
    pair.sides.forEach(side => { side.values.backup = side.last.backups.at(-1).name; });
    const chosen = side => ({ name:side.values.backup });
    await pair.post('/api/backup-preview', chosen);
    await save(pair, data => { data.orders[0].amount = 4321; data.orders.push(order('o9', 'K26120101', 'Alice Baker')); delete data.customers['Zoë Ünal']; data.customers['Bob Lee'].note = 'changed'; data.shape = 1; });
    await pair.post('/api/backup-preview', chosen);
    for (const name of ['', '../trade-order-system.sqlite', 'trade-order-data-20200101-000000.sqlite', 'holiday.sqlite', 5, null]) {
      await pair.post('/api/backup-preview', { name });
      await pair.post('/api/restore-backup', { name });
    }
    await pair.post('/api/restore-backup', chosen, { fresh:true });
    await readAll(pair);
    await pair.snapshot('restoring');
    await save(pair, data => { data.orders[0].note = 'after the restore'; });
    // A broken backup, and one from another program.
    pair.files(dir => {
      write(dir, 'backups/trade-order-data-20200101-000000.sqlite', Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(5000, 7)]));
      write(dir, 'backups/trade-order-data-20200102-000000.sqlite', 'text');
      const db = new DatabaseSync(path.join(dir, 'backups', 'trade-order-data-20200103-000000.sqlite'));
      db.exec('CREATE TABLE notes(a); INSERT INTO notes VALUES(1)');
      db.close();
    });
    for (const day of ['01', '02', '03']) {
      await pair.post('/api/backup-preview', { name:`trade-order-data-202001${day}-000000.sqlite` });
      await pair.post('/api/restore-backup', { name:`trade-order-data-202001${day}-000000.sqlite` }, { fresh:true });
    }
    await pair.post('/api/manual-backup', {}, { fresh:true });
    pair.files(dir => ['01', '02', '03'].forEach(day => fs.rmSync(path.join(dir, `backups/trade-order-data-202001${day}-000000.sqlite`))));

    // Another folder for the backups, inside and outside the data.
    for (const backupDir of ['relative/folder', '/etc/hosts/x', side => side.dir, side => path.join(side.dir, 'attachments', 'x'), side => `${side.home}/drive/../drive/OTS`]) {
      await pair.post('/api/backup-settings', side => ({ backupDir:typeof backupDir === 'function' ? backupDir(side) : backupDir }));
    }
    await pair.post('/api/manual-backup', {}, { fresh:true });
    await pair.get('/api/backups');
    await pair.diskUsage();
    // The drive goes away while the program runs, and comes back.
    pair.files((dir, side) => { fs.renameSync(path.join(side.home, 'drive'), path.join(side.home, 'away')); write(side.home, 'drive', 'not a folder'); });
    await pair.post('/api/manual-backup', {}, { fresh:true });
    for (const route of ['/api/backups', '/api/backup-settings', '/api/health']) await pair.get(route, { label:`GET ${route} without the drive` });
    pair.files((dir, side) => { fs.rmSync(path.join(side.home, 'drive')); fs.renameSync(path.join(side.home, 'away'), path.join(side.home, 'drive')); });
    await pair.restart();
    await pair.get('/api/backup-settings');
    pair.files((dir, side) => { fs.rmSync(path.join(side.home, 'drive'), { recursive:true }); write(side.home, 'drive', 'a file where the folder was'); });
    await pair.get('/api/backup-settings');
    await pair.post('/api/manual-backup', {}, { fresh:true });
    await pair.post('/api/backup-before-change', { reason:'import' }, { fresh:true });
    await save(pair, data => { data.orders[0].note = 'saved without a place for backups'; });
    await pair.post('/api/backup-settings', { backupDir:'default' });
    await pair.post('/api/backup-settings', '');

    for (const body of [{ name:'订单 1.csv', text:'\ufeffa,b\n"1"' }, { name:'订单 1.csv', text:'again' }, { name:'a/b\\c.JSON', text:'{}' }, { name:'ok\u202evsc.json', text:'{}' }, { name:' ..x:*?.txt', text:'' }, { name:'x.exe', text:'' }, { name:`${'中'.repeat(100)}.csv`, text:'' }, { name:`${'x'.repeat(196)}.csv`, text:'' }, { name:`${'x'.repeat(197)}.csv`, text:'' }, { name:'a.csv', text:5 },
      { name:'a.xlsx', base64:Buffer.from('PK\x03\x04rest').toString('base64') }, { name:'b.xlsx', base64:'AAAA' }, { name:'c.xlsx', text:'x' }, {}]) await pair.post('/api/export-file', body, { label:`export ${JSON.stringify(body).slice(0, 60)}` });
    // These start a program of macOS; on Linux they show what happens when it is not there.
    if (process.platform !== 'darwin') {
      for (const fileUrl of ['/attachments/o1/pay.png', '/attachments/top.png', '/other', '/attachments/%2e%2e/x', 5, undefined]) await pair.post('/api/open-attachment-folder', { fileUrl });
      await pair.post('/api/open-data-folder');
      await pair.post('/api/choose-backup-folder');
      for (const url of ['https://www.dhl.com/track?a=1 2', 'http://www.dhl.com/', 'https://dhl.com.evil.example/', 'https://UPS.com', 'x', 5]) await pair.post('/api/open-url', { url });
    }
    await sleep(300);
  }
});

// What only shows with many orders, many old backups or an odd backup.
scenario('many pictures', 'the lists that are cut, the rotation that comes by itself, backups with something missing', {
  seed:dir => {
    const lost = Array.from({ length:14 }, (_, index) => order(`lost${index}`, index < 2 ? ['', ' '][index] : `K26${100000 + index}`, 'Alice Baker', { attachments:[{ fileUrl:`/attachments/lost/${index}.png` }] }));
    const kept = Array.from({ length:6 }, (_, index) => order(`kept${index}`, index ? `K27${100000 + index}` : '', 'Bob Lee', { attachments:[
      // One is its own small picture, one shows its small picture somewhere else as the picture itself.
      { fileUrl:`/attachments/kept/${index}.png`, thumbUrl:`/attachments/kept/${index === 3 ? '3' : `${index}-thumb`}.png` }] }));
    const customers = Object.fromEntries(Array.from({ length:12 }, (_, index) => [`Customer ${index}`, { client:`Customer ${index}` }]));
    write(dir, 'trade-order-data.json', file({ ...shop(), orders:[...lost, ...kept], customers:{ ...shop().customers, ...customers } }));
    for (let index = 0; index < 6; index++) { write(dir, `attachments/kept/${index}.png`, 'p'.repeat(5000 * (index + 1))); if (index !== 3) write(dir, `attachments/kept/${index}-thumb.png`, 't'.repeat(4200 * (index + 1))); }
    write(dir, 'attachments/kept/note.txt', 'nobody refers to it');
  },
  env:{ TRADE_ATTACHMENT_CLEANUP_DELAY_MS:'50', TRADE_ATTACHMENT_CLEANUP_GAP_MS:'0' },
  async run(pair) {
    await pair.get('/api/data');
    await pair.diskUsage();
    await pair.post('/api/manual-backup', {}, { fresh:true });
    pair.sides.forEach(side => { side.values.backup = side.last.name || fs.readdirSync(path.join(side.dir, 'backups')).find(name => name.endsWith('.sqlite')); });
    const chosen = side => ({ name:side.values.backup });
    // The backup after a save: only when the last one is an hour old, and then the old ones go as well.
    const now = Date.now();
    pair.files(dir => {
      for (let days = 100; days < 140; days++) age(write(dir, `backups/trade-order-data-${localStamp(new Date(now - days * 24 * hour))}.sqlite`, 'old'), days * 24 * hour);
      const meta = path.join(dir, 'backup-meta.json');
      write(dir, 'backup-meta.json', { ...JSON.parse(fs.readFileSync(meta, 'utf8')), lastBackupAt:now - 2 * hour });
    });
    await pair.freshSecond();
    await save(pair, data => { data.orders[0].note = 'an hour later'; });
    await pair.snapshot('the rotation that comes by itself');
    await save(pair, data => { data.orders[0].note = 'at once again'; for (let index = 0; index < 12; index++) delete data.customers[`Customer ${index}`]; });
    await pair.snapshot('no second backup');
    await pair.post('/api/backup-preview', chosen);

    // Pictures: one is a link here, one is gone here, one has other content, one is missing in the backup, one in both.
    pair.files((dir, side) => {
      const here = name => path.join(dir, 'attachments/kept', name);
      const there = name => path.join(dir, 'backups', `${side.values.backup}.attachments`, 'kept', name);
      fs.rmSync(here('0.png')); fs.symlinkSync(here('0-thumb.png'), here('0.png'));
      fs.rmSync(here('1.png'));
      fs.rmSync(here('2.png')); write(dir, 'attachments/kept/2.png', 'q'.repeat(15000));
      fs.rmSync(there('3.png'));
      fs.rmSync(here('4.png')); fs.rmSync(there('4.png'));
      fs.rmSync(there('5.png')); fs.symlinkSync(here('5-thumb.png'), there('5.png'));
    });
    await pair.post('/api/restore-backup', chosen, { fresh:true });
    await pair.snapshot('pictures that do not fit');

    // Backups whose own notes are odd: nothing that says it was ever filled, no revision, a high one, one that is no number.
    for (const [day, change] of [['01', "DELETE FROM metadata WHERE key = 'initialized'"], ['02', "DELETE FROM metadata WHERE key = 'revision'"], ['03', "UPDATE metadata SET value = '900' WHERE key = 'revision'"], ['04', "UPDATE metadata SET value = 'x' WHERE key = 'revision'"]]) {
      const name = `trade-order-data-202601${day}-000000.sqlite`;
      pair.files((dir, side) => {
        const target = path.join(dir, 'backups', name);
        fs.copyFileSync(path.join(dir, 'backups', side.values.backup), target);
        const db = new DatabaseSync(target); db.exec(change); db.close();
      });
      await pair.post('/api/restore-backup', { name }, { fresh:true });
      await readAll(pair);
      await save(pair, data => { data.orders[0].note = `after ${day}`; });
      await pair.restart();
      await readAll(pair);
    }
    await sleep(300);
  }
});

scenario('renewals', 'the subscription tables', {
  seed:seedShop,
  async run(pair) {
    const item = (more = {}) => ({ id:'sub-fixed-0001', name:'  Editor  ', amount:12.345, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:'2026-01-31', category:'软件', ...more });
    const put = (more, envelope = {}, label = '') => pair.post('/api/subscriptions/save', { item:item(more), ...envelope }, { label:`renewal ${label || JSON.stringify(more).slice(0, 90)}` });
    await pair.get('/api/subscriptions');
    // The second id first: lists go by the time of making, not by id.
    await put({ id:'sub-fixed-0002', name:'域名', amount:'88.005', currency:'CNY', cycleUnit:'month', cycleCount:12, autoRenew:false, category:'工具效率', color:'#ABCDEF', note:' n ', provider:'P', paymentMethod:'支付宝', extra:{ b:1, 10:2, 2:[5.0, 1e21] } });
    await put({});
    await put({ id:'sub-fixed-0003', cycleAnchorDay:31, priceChanges:[{ from:'2026-03-31', amount:9.999 }, { from:'2026-02-28', amount:0, once:true }, { from:'2026-02-10', amount:1, once:true }, { from:'2025-01-01', amount:'7' }, { from:'2026-03-31', amount:8 }, { from:'2026-05-31', amount:9.996 }] });
    await put({ id:'sub-fixed-0004', cycleUnit:'day', cycleCount:7, startDate:'2026-06-01', terms:[{ startDate:'2026-01-01', until:'2026-03-01', amount:5, currency:'TRY', cycleUnit:'day', cycleCount:30, category:'工具效率' }, { startDate:'2026-03-01', until:'2026-06-01', amount:'6.005', currency:'USD', cycleUnit:'month', cycleCount:1, category:'AI', paymentMethod:'x' }], status:'cancelled', endsOn:'2026-07-01', stopOn:'2026-08-01', renewedThrough:'2026-06-15' });
    await put({ id:'sub-fixed-0005', iconImage:image, cycleUnit:undefined, cycleCount:undefined, cycleMonths:12 });
    for (const more of [
      { amount:0 }, { amount:0.004 }, { amount:'1,2' }, { amount:1e8 }, { amount:null }, { amount:' 5 ' }, { currency:'EUR' }, { cycleCount:0 }, { cycleCount:'3' }, { cycleCount:121 }, { cycleUnit:'week' }, { startDate:'2026-02-30' }, { startDate:'2026-1-1' }, { startDate:later(4000) },
      { name:'' }, { name:'x'.repeat(81) }, { name:'😀'.repeat(40) }, { name:'😀'.repeat(41) }, { name:5 }, { color:'red' }, { color:'#12345G' }, { status:'off' }, { status:'cancelled' }, { status:'cancelled', endsOn:'2025-01-01' }, { stopOn:'2025-01-01' }, { autoRenew:'false' }, { id:'short' }, { id:'bad id !!!' },
      { extra:[] }, { extra:{ a:'x'.repeat(4000) } }, { iconImage:'http://x' }, { iconImage:`data:image/png;base64,${'A'.repeat(60000)}` }, { cycleAnchorDay:30 }, { cycleAnchorDay:31.5 }, { priceChanges:{} }, { priceChanges:[null] }, { priceChanges:[{ from:'2026-01-31', amount:-1 }] }, { terms:'x' }, { terms:[{}] }, { category:'constructor' }, { category:'' }
    ]) await put({ id:'sub-fixed-0009', ...more });
    for (const body of [{}, { item:null }, { item:[] }, { item:'x' }]) await pair.post('/api/subscriptions/save', body);
    // Edits against the version the page saw; undo of a delete.
    await pair.get('/api/subscriptions');
    const seen = (id, side) => side.values.items.find(entry => entry.id === id);
    const keep = () => pair.sides.forEach(side => { side.values.items = side.last.items; });
    keep();
    await pair.post('/api/subscriptions/save', side => ({ item:{ ...seen('sub-fixed-0001', side), name:'Changed' } }));
    await pair.post('/api/subscriptions/save', side => ({ item:{ ...seen('sub-fixed-0001', side), name:'Changed late' } }));
    await pair.post('/api/subscriptions/save', side => ({ item:{ ...seen('sub-fixed-0001', side), id:'sub-fixed-0008' }, baseUpdatedAt:'2026-01-01T00:00:00.000Z' }));
    await pair.post('/api/subscriptions/delete', { id:'sub-fixed-0002' });
    await pair.post('/api/subscriptions/delete', { id:'sub-fixed-0002', baseUpdatedAt:'x' });
    await pair.post('/api/subscriptions/delete', { id:'nothing-here', baseUpdatedAt:'x' });
    await pair.post('/api/subscriptions/delete', { id:5 });
    await pair.post('/api/subscriptions/delete', side => ({ id:'sub-fixed-0002', baseUpdatedAt:seen('sub-fixed-0002', side).updatedAt }));
    await pair.post('/api/subscriptions/save', side => ({ item:{ ...seen('sub-fixed-0002', side), updatedAt:'other' }, restore:true }));
    await pair.post('/api/subscriptions/save', side => ({ item:seen('sub-fixed-0002', side), restore:true }));
    await pair.post('/api/subscriptions/save', side => ({ item:seen('sub-fixed-0002', side), restore:true }));
    for (const usdCnyRate of [7.123456, '6.9', 0, -1, 101, 'x', null, 0.00001]) await pair.post('/api/subscriptions/rate', { usdCnyRate });
    const wallet = more => pair.post('/api/subscriptions/wallet', { method:'支付宝', balance:100.005, currency:'CNY', asOf:'2026-11-01', ...more });
    await wallet({});
    await wallet({ base:null });
    await wallet({ base:{ balance:100.01, currency:'CNY', asOf:'2026-11-01' }, balance:-5.5, settled:['sub-fixed-0001|2026-12-31', 'sub-fixed-0001|2026-12-31'], owed:['sub-fixed-0003|2026-10-31'] });
    for (const more of [{ method:'' }, { method:'__proto__' }, { balance:'x' }, { balance:1e9 }, { asOf:later(60) }, { settled:'x' }, { settled:['bad'] }, { currency:'EUR' }, { method:'微信支付', balance:null }]) await wallet(more);
    await wallet({ method:'10' });
    await wallet({ method:'2' });
    await wallet({ method:'a\ud83d' });
    await wallet({ method:'a\ud83d', balance:null });
    const options = more => pair.post('/api/subscriptions/options', { baseOptions:{ customCycles:[], customPaymentMethods:[], customCategories:[] }, ...more });
    await options({ customCycles:[{ unit:'day', count:10 }, { unit:'day', count:'10' }], customPaymentMethods:['stripe ', '现金', '现金'], customCategories:['工具效率', '保险', '保险', 'AI'] });
    await options({ customCycles:[] });
    await options({ customCategories:['x'], baseOptions:{ customCategories:['保险'] } });
    for (const more of [{ customCycles:'x' }, { customCycles:[null] }, { customPaymentMethods:Array.from({ length:31 }, (_, index) => `m${index}`) }, { customCategories:[''] }, { customCategories:[], baseOptions:null }, {}]) await options(more);
    await pair.get('/api/subscriptions');
    await pair.restart();
    await pair.get('/api/subscriptions');
  }
});

scenario('costs', 'the cost tables', {
  seed:seedShop,
  async run(pair) {
    const item = (more = {}) => ({ id:'cost-fixed-0001', kind:'base', per:'total', name:' 年费 ', amount:'29800.005', startsOn:'2026-01-01', endsOn:'2026-12-31', paidOn:'2025-12-20', note:'n', ...more });
    const put = (more, envelope = {}) => pair.post('/api/costs/save', { book:'platform', item:item(more), ...envelope }, { label:`cost ${JSON.stringify({ ...more, ...envelope }).slice(0, 90)}` });
    await pair.get('/api/costs');
    await put({});
    await put({ id:'cost-fixed-0002', kind:'top', name:'顶展', auctionOn:'2026-01-05', clicks:120 });
    await put({ id:'cost-fixed-0003', kind:'rent', per:'month', endsOn:'', amount:5000 }, { book:'company' });
    await put({ id:'cost-fixed-0004', kind:'wage', per:'month', endsOn:'2026-06-30', amount:0.015 }, { book:'company' });
    for (const [more, envelope] of [[{ amount:0 }], [{ amount:'x' }], [{ amount:1e12 }], [{ kind:'x' }], [{ per:'day' }], [{ startsOn:'2026-02-30' }], [{ endsOn:'2025-01-01' }], [{ endsOn:'2036-01-02' }], [{ endsOn:'' }], [{ name:'' }], [{ clicks:1.5 }], [{ kind:'top', clicks:1.5 }], [{ kind:'top', clicks:'7' }], [{ id:'x' }], [{}, { book:'none' }], [{}, { book:'company' }], [{}, { item:null }], [{ note:'x'.repeat(201) }]]) await put({ id:'cost-fixed-0009', ...more }, envelope);
    await pair.post('/api/costs/save-many', { book:'platform', items:[item({ kind:'other', name:'a', startsOn:'2026-02-01' }), item({ kind:'other', name:'b', id:'ignored' })] });
    for (const items of [[], 'x', [null], [item(), item({ amount:'' })], Array.from({ length:501 }, () => item()), Array.from({ length:500 }, (_, index) => item({ startsOn:new Date(Date.UTC(2024, 0, 1 + index)).toISOString().slice(0, 10) }))]) await pair.post('/api/costs/save-many', { book:'platform', items }, { label:`many costs ${JSON.stringify(items).slice(0, 60)}` });
    const month = more => pair.post('/api/costs/month', { book:'platform', kind:'ad', month:'2026-03', amount:'1234.565', ...more });
    await month({});
    await month({ base:1234.57, amount:5 });
    await month({ base:1, amount:6 });
    for (const more of [{ month:'2026-13' }, { month:later(70).slice(0, 7) }, { kind:'x' }, { amount:'x' }, { amount:-1 }, { base:'x' }, { month:'2026-04', amount:0 }, { amount:null }]) await month(more);
    await month({ month:'2026-01', amount:3 });
    await month({ book:'company', kind:'utility', amount:88 });
    await pair.get('/api/costs');
    pair.sides.forEach(side => { side.values.items = side.last.items; });
    const seen = side => side.values.items.find(entry => entry.id === 'cost-fixed-0001');
    await pair.post('/api/costs/save', side => ({ book:'platform', item:{ ...seen(side), name:'第二版' }, baseUpdatedAt:seen(side).updatedAt }));
    await pair.post('/api/costs/save', side => ({ book:'platform', item:{ ...seen(side), name:'第三版' }, baseUpdatedAt:seen(side).updatedAt }));
    await pair.post('/api/costs/save', side => ({ book:'platform', item:seen(side), restore:true }));
    await pair.post('/api/costs/delete', side => ({ id:seen(side).id, baseUpdatedAt:seen(side).updatedAt }));
    await pair.get('/api/costs', { quiet:true });
    await pair.post('/api/costs/delete', side => ({ id:seen(side).id, baseUpdatedAt:side.last.items.find(entry => entry.id === 'cost-fixed-0001').updatedAt }));
    await pair.post('/api/costs/save', side => ({ book:'platform', item:seen(side), baseUpdatedAt:seen(side).updatedAt }));
    await pair.post('/api/costs/save', side => ({ book:'platform', item:seen(side), restore:true }));
    for (const body of [{ id:'nothing-here', baseUpdatedAt:'' }, { id:'cost-fixed-0002' }, {}]) await pair.post('/api/costs/delete', body);
    await pair.get('/api/costs');
  }
});

scenario('tasks', 'the task tables', {
  seed:seedShop,
  async run(pair) {
    const task = (number, more = {}) => ({ id:`task-fixed-000${number}`, title:` 任务 ${number} `, ...more });
    const put = (value, more = {}) => pair.post('/api/my-tasks/save', { task:value, ...more }, { label:`task ${JSON.stringify({ ...value, ...more }).slice(0, 100)}` });
    await pair.get('/api/my-tasks');
    await put(task(1));
    await put(task(2, { dueOn:'2026-01-31', repeat:'monthly', dueTime:'09:30', priority:3, category:' 工作 ', note:' 两行\n文字 ', subtasks:[{ id:'step-0001', title:'一', done:true }, { id:'step-0002', title:'二' }] }));
    await put(task(3, { dueOn:later(2), repeat:'weekdays', important:true, category:'工作' }));
    await put(task(4, { status:'doing', position:0 }));
    await put(task(5, { status:'done', dueOn:'2026-02-28', repeat:'yearly', repeatOn:'2026-02-29' }));
    await put(task(6, { dueOn:'2026-02-28', repeat:'monthly', repeatOn:'2026-02-31' }));
    for (const more of [{ title:'' }, { title:'x'.repeat(201) }, { title:5 }, { dueOn:'2026-02-30' }, { dueTime:'09:30' }, { dueOn:'2026-01-01', dueTime:'24:00' }, { repeat:'daily' }, { dueOn:'2026-01-01', repeat:'hourly' }, { dueOn:'2026-01-01', repeat:'constructor' }, { repeatOn:'2026-02-32' }, { priority:4 }, { priority:'1' }, { category:'x'.repeat(21) }, { status:'none' }, { subtasks:'x' }, { subtasks:[null] }, { subtasks:[{ id:'step-0001', title:'a' }, { id:'step-0001', title:'b' }] }, { note:5 }, { note:'x'.repeat(2001) }, { id:'x' }]) await put(task(9, more));
    await put(null);
    const read = async () => { await pair.get('/api/my-tasks'); pair.sides.forEach(side => { side.values.tasks = side.last.tasks; }); };
    const seen = (side, number) => side.values.tasks.find(entry => entry.id === `task-fixed-000${number}`);
    await read();
    const move = body => pair.post('/api/my-tasks/move', body, { label:`move ${JSON.stringify(body)}` });
    // Finishing a repeating task makes the next one; taking it back removes that one again.
    for (const number of [1, 2, 3, 6]) await move({ id:`task-fixed-000${number}`, status:'done' });
    await read();
    await pair.post('/api/my-tasks/move', side => ({ id:'task-fixed-0002', status:'todo', index:0, undoSpawn:side.values.tasks.find(entry => /任务 2/.test(entry.title) && entry.status !== 'done')?.id }));
    await move({ id:'task-fixed-0004', status:'todo', index:1 });
    await move({ id:'task-fixed-0004', status:'todo', index:99 });
    for (const body of [{ id:'task-fixed-0004', status:'todo' }, { id:'task-fixed-0004', status:'x', index:0 }, { id:'nothing-here', status:'done' }, {}]) await move(body);
    await read();
    await pair.post('/api/my-tasks/save', side => ({ task:{ ...seen(side, 4), title:'改过' }, baseUpdatedAt:seen(side, 4).updatedAt }));
    await pair.post('/api/my-tasks/save', side => ({ task:{ ...seen(side, 4), title:'晚了' }, baseUpdatedAt:seen(side, 4).updatedAt }));
    await pair.post('/api/my-tasks/save', { task:task(8), baseUpdatedAt:'x' });
    await pair.post('/api/my-tasks/delete', side => ({ id:'task-fixed-0004', baseUpdatedAt:seen(side, 4).updatedAt }));
    await read();
    pair.sides.forEach(side => { side.values.gone = seen(side, 4); });
    await pair.post('/api/my-tasks/delete', side => ({ id:'task-fixed-0004', baseUpdatedAt:side.values.gone.updatedAt }));
    for (const body of [{ id:'task-fixed-0001' }, { id:'nothing-here', baseUpdatedAt:'' }, {}]) await pair.post('/api/my-tasks/delete', body);
    await pair.post('/api/my-tasks/save', side => ({ task:side.values.gone, restore:true }));
    await pair.post('/api/my-tasks/save', side => ({ task:side.values.gone, restore:true }));
    for (const items of [[{ id:'task-fixed-0002', dueOn:'2026-05-05' }], [{ id:'task-fixed-0002', dueOn:'2026-05-06' }, { id:'nothing-here', dueOn:'2026-05-06' }], [{ id:'task-fixed-0002', dueOn:'x' }], [], 'x', [null]]) await pair.post('/api/my-tasks/reschedule', { items }, { label:`reschedule ${JSON.stringify(items)}` });
    await read();
    await pair.post('/api/my-tasks/reschedule', side => ({ items:side.values.tasks.filter(entry => entry.status !== 'done').map(entry => ({ id:entry.id, dueOn:later(1), baseUpdatedAt:entry.updatedAt })) }));
    for (const body of [{ from:'工作', to:'公司' }, { from:'公司', to:'公司' }, { from:'公司', to:'' }, { from:'none', to:'x' }, { from:'公司' }, {}]) await pair.post('/api/my-tasks/categories/rename', body);
    for (const body of [{ column:{ id:'wait-0001', name:' 等别人 ' }, index:0 }, { column:{ name:'新的一列' } }, { column:{ id:'todo', name:'待办' } }, { column:{ id:'todo', name:'待办' }, index:2 }, { column:{ name:'待办' } }, { column:{ name:'已完成' } }, { column:{ name:'' } }, { column:{ id:'none-0001', name:'x' } }, {}]) await pair.post('/api/my-tasks/columns/save', body);
    for (let count = 5; count < 12; count++) await pair.post('/api/my-tasks/columns/save', { column:{ name:`第 ${count} 列` } });
    await put(task(7, { status:'doing' }));
    for (const body of [{ id:'doing', moveTo:'todo' }, { id:'none' }, { id:'todo', moveTo:'none' }, { id:'todo' }]) await pair.post('/api/my-tasks/columns/delete', body);
    await read();
    // Tasks that share a place in their column go by the time they were made, here the other way round than they were written.
    await pair.restart({ between:() => pair.files(dir => {
      const db = new DatabaseSync(path.join(dir, 'trade-order-system.sqlite'));
      db.prepare('SELECT id FROM my_tasks ORDER BY rowid DESC').all().forEach(({ id }, at) => db.prepare('UPDATE my_tasks SET position = 0, created_at = ? WHERE id = ?').run(new Date(Date.UTC(2026, 0, 1 + at)).toISOString(), id));
      db.close();
    }) });
    await pair.get('/api/my-tasks');
  }
});

scenario('settings', 'the settings files, whole, old and broken', {
  seed:dir => {
    seedShop(dir);
    // From versions that kept the keys in the settings files.
    write(dir, 'ai-settings.json', { enabled:'是', provider:'custom', baseUrl:'https://ai.example.com/v1///', model:' m ', apiKey:'sk-made-up-0001', extra:1 });
    write(dir, 'tracking-settings.json', { dhlApiEnabled:'是', dhlApiKey:' dhl-made-up ', fedexApiKey:'fx', autoRunTimes:'08:30', lastAutoOkCount:'3', lastStatus:7, other:true });
  },
  async run(pair) {
    await pair.snapshot('the keys moved out');
    for (const route of ['/api/ai-settings', '/api/tracking-settings', '/api/pi-settings', '/api/feishu-settings', '/api/ai-usage', '/api/ai-usage?page=2&model=x&host=y', '/api/daily-brief', '/api/login', '/api/login?check=1']) await pair.get(route);
    for (const body of [{ enabled:'否', model:'other' }, { apiKey:' sk-made-up-0002-longer ' }, { baseUrl:'https://ai.example.com/v1' }, { baseUrl:'https://AI.example.com:443/v1/' }, { baseUrl:'https://other.example.com' }, { apiKey:'short' }, { baseUrl:'http://ai.example.com' }, { baseUrl:'https://u:p@ai.example.com' }, { baseUrl:'nope' }, { provider:'zhipu' }, { provider:'zhipu', baseUrl:'https://open.bigmodel.cn/api/paas/v4' }, { model:'x'.repeat(201) }, { model:{ a:1 } }, { model:5 }, { model:null, lastTestStatus:'' }]) await pair.post('/api/ai-settings', body);
    for (const body of [{}, { model:'m' }, { messages:'x' }, { messages:[{ role:'user', content:'hi' }] }]) await pair.post('/api/ai-chat', body);
    for (const body of [{ autoRunTimes:' 9:05，18:00 ,' }, { autoRunTimes:'25:00' }, { autoRunTimes:'1:00,2:00,3:00,4:00,5:00,6:00,7:00' }, { autoRunTimes:'' }, { dhlApiKey:'', fedexApiKey:'fedex-made-up-key', fedexApiSecret:'123456' }, { fedexEnv:'prod', autoDhlUpdate:'否', lastAutoOkCount:'7', lastAutoFailCount:'x' }, { dhlApiKey:'x'.repeat(1001) }, { lastStatus:['x'] }]) await pair.post('/api/tracking-settings', body);
    await pair.get('/api/tracking-settings');
    for (const body of [{ companyName:' Made Up Ltd ', validDays:'30', paymentInfo:'line 1\nline 2', logo:image }, { validDays:0 }, { validDays:'' }, { validDays:7.9 }, { validDays:'abc' }, { logo:'http://x' }, { logo:'' }, { address:'x'.repeat(501) }, { terms:5 }]) await pair.post('/api/pi-settings', body);
    await pair.get('/api/pi-settings');
    for (const body of [{ profile:'BOT', chatId:'oc_1' }, { profile:'BOT 2', chatName:' 群 ', cliPath:'/none/lark-cli' }, { chatId:'bad' }, { cliPath:'relative' }, { cliPath:'' }, { chatName:'a\u0001' }, { profile:'OTS_BOT_CONFIGURE' }, { profile:'-x' }, { profile:'机器人 é٣' }, { chatId:5 }]) await pair.post('/api/feishu-settings', body);
    await pair.get('/api/feishu-settings');
    for (const kind of [undefined, 'dhl', 'ai', 'x', 5, { a:1 }]) if (kind === undefined || kind === 'dhl' || kind === 'x') await pair.post('/api/tracking-settings', { dhlApiEnabled:'否', fedexApiEnabled:'否' }), await pair.post('/api/api-status', { kind }); else await pair.post('/api/api-status', { kind });
    await pair.post('/api/api-status', '');
    const rates = async label => { for (const route of ['/api/ecb-rates', '/api/usd-cny-rate', '/api/try-cny-rate']) await pair.get(route, { label:`${route} ${label}` }); };
    await rates('without anything');
    await pair.snapshot('all settings');
    // Rates kept from before. The network stays off, so what is too old stays, marked as such.
    const ago = hours => new Date(Date.now() - hours * hour).toISOString();
    const beijingDay = hours => new Date(Date.now() + (8 - hours) * hour).toISOString().slice(0, 10);
    const kept = { source:'boc', sourceLabel:'中国银行现汇买入价', rate:7.0123, publishedAt:`${beijingDay(0)} 10:30:00`, fetchedAt:ago(0), quotes:[], failed:[] };
    for (const [ecb, bank] of [
      [{ updatedAt:ago(1), rates:[{ date:'2026-11-02', rates:{ EUR:1, USD:1.1 } }] }, kept], [{ updatedAt:ago(25), rates:[{}] }, { ...kept, publishedAt:beijingDay(24) }], [{ updatedAt:'x', rates:[1] }, { ...kept, publishedAt:beijingDay(24), fetchedAt:ago(25) }],
      [{ rates:[1] }, { ...kept, fetchedAt:ago(-2) }], [{ updatedAt:ago(1), rates:[] }, { ...kept, source:'other' }], [{ updatedAt:ago(1), rates:'x' }, { ...kept, rate:'7.1' }], [[], { ...kept, rate:4.9 }], [null, { ...kept, source:'icbc', fetchedAt:'' }]
    ]) {
      pair.files(dir => { write(dir, 'exchange-rates-cache.json', ecb); write(dir, 'usd-cny-rate-cache.json', bank); write(dir, 'try-cny-rate-cache.json', { ...bank, rate:bank.rate / 40 }); });
      await rates(`kept: ${JSON.stringify(ecb).slice(0, 40)}`);
    }
    pair.files(dir => ['exchange-rates-cache.json', 'usd-cny-rate-cache.json', 'try-cny-rate-cache.json'].forEach(name => write(dir, name, '{"rate":')));
    await rates('cut off');
    // The list of calls to the AI provider: sums, months in Taipei, pages, filters.
    const call = (at, more = {}) => ({ id:`call-${at}`, time:new Date(Date.UTC(2026, at % 12, 1 + at % 28, 15 + at % 3, 59, 59)).toISOString(), endpointHost:at % 3 ? 'openrouter.ai' : 'ai.example.com', generationId:'', model:`m${at % 4}`, purpose:'order', status:'success', durationMs:at, costUsd:at % 5 ? at * 0.0001 : null, promptTokens:at, completionTokens:null, ...more });
    const calls = [...Array.from({ length:57 }, (_, at) => call(at)), call(57, { time:new Date().toISOString(), costUsd:0 }), call(58, { time:'x', costUsd:0.1 + 0.2 })];
    // The first half hour of this month in Taipei, which in UTC still belongs to the month before.
    const taipei = new Date(Date.now() + 8 * hour);
    calls.splice(5, 0, call(59, { time:new Date(Date.UTC(taipei.getUTCFullYear(), taipei.getUTCMonth(), 1, -8, 30)).toISOString(), costUsd:0.0321 }));
    for (const records of [calls.slice(0, 59), calls, [call(1, { costUsd:-1 })], [call(1, { costUsd:undefined })], [call(1, { id:5 })], [null], 'x']) {
      pair.files(dir => write(dir, 'ai-usage.json', { version:1, startedAt:null, records }));
      for (const query of ['', '?page=2', '?page=2&pageSize=7', '?page=99&pageSize=500', '?page=x&pageSize=0', '?page=1.9&pageSize=-3', '?model=m1', '?model=m1&endpointHost=openrouter.ai', '?endpointHost=nobody']) await pair.get(`/api/ai-usage${query}`, { label:`AI calls${query}` });
    }
    pair.files(dir => write(dir, 'ai-usage.json', { version:2, records:[] }));
    await pair.get('/api/ai-usage');
    // Files someone edited by hand, cut off or swapped for something else.
    for (const content of ['', '{', '[]', 'null', '"x"', '{"profile":“BOT”}', '\ufeff{"profile":"BOT","chatId":"oc_2","companyName":"BOM","enabled":"是"}', `{"a":"${'x'.repeat(17000)}"}`, '{"profile":"BOT","chatId":"oc_1" "x"}', '{"companyName":["x"],"validDays":{},"model":7,"autoRunTimes":[]}']) {
      pair.files(dir => ['ai-settings.json', 'tracking-settings.json', 'pi-settings.json', 'feishu-settings.json', 'ai-usage.json', 'ui-prefs.json', 'backup-meta.json', 'daily-brief.json', 'secrets/tracking-credentials.json'].forEach(name => write(dir, name, content)));
      for (const route of ['/api/ai-settings', '/api/tracking-settings', '/api/pi-settings', '/api/feishu-settings', '/api/ai-usage', '/api/backup-settings', '/'].filter(route => route !== '/api/backup-settings' || content !== 'null')) await pair.get(route, { label:`GET ${route} with ${content.slice(0, 30)}` });
      await pair.post('/api/pi-settings', { phone:'1' }, { label:`PI settings over ${content.slice(0, 30)}` });
    }
    pair.files(dir => { fs.rmSync(path.join(dir, 'feishu-settings.json')); fs.symlinkSync('ai-settings.json', path.join(dir, 'feishu-settings.json')); write(dir, 'ui-prefs.json', '{"ok":"1","Bad":"2","n":3,"10":"a","2":"b"}'); });
    await pair.get('/api/feishu-settings');
    await pair.post('/api/feishu-settings', { profile:'BOT', chatId:'oc_3' });
    await pair.get('/');
    await pair.restart();
    await pair.get('/api/daily-brief');
  }
});

// Answers of the carriers, by tracking number.
// What carriers write, one for each way the server reads it and some that only look like it.
const carrierTexts = ['Not yet delivered', 'not been delivered', 'Undeliverable', 'Delivery attempt', 'Delivery failed', 'delivery  exception', 'Attempted delivery', '未签收', '派送失败', '派送中', '正在派送', 'OUT FOR DELIVERY', 'vehicle for delivery', 'With delivery courier',
  'Ready for pickup', 'Available for pickup', 'Hold at location', 'Holding at FedEx location', 'Held at fedex location', '海关异常', '退回', '滞留', '扣件', 'Exception', 'Expired', 'Returned to sender', 'On hold', 'Held by customs', 'Clearance delay', 'Customs delay', 'Cancelled',
  '已签收', '包裹 已签收', '客户签收成功', '等待已签收', 'Delivered', 'Delivered.', 'deliveredx', ' Delivered - front desk', 'The shipment has been successfully delivered', 'Your parcel was delivered', 'Item is delivered', 'Will be delivered', 'Estimated to be delivered', '运输中', '转运中', '在途中',
  'In transit', 'Arrived', 'Departed facility', 'Processed', 'At local facility', 'At destination', '已发货', '已揽收', '信息已收到', 'Shipment information received', 'Info received', 'Label created', 'Picked up', 'Pre-transit', 'Something else', 'İN TRANSIT', '', 5, null];
const dhlCodes = ['', 'transit', 'DELIVERED', 'failure', 'pre-transit', 'unknown'];
const fedexCodes = 'OC PU PX IT AR DP IN AF CC CP EA ED EO EP FD LO OF PF PL PM SF TR OD HL HP DL DE SE CA RS DY CD od ZZ'.split(' ');
// Dates in words or as 1/2/2026 are left out: V8 reads them, the Rust server passes them on as they are (PORTING.md).
const carrierTimes = ['2026-11-01T08:00:00', '2026-11-01T08:00:00Z', '2026-11-01T08:00:00+05:30', '2026-11-01T08:00:00.123-06:00', '2026-11-01', '2026-11-01 08:00', '2026-02-30T08:00:00', '2026-11-01T24:00:00', '2026-11-01T25:00:00', '20261101', 'soon, and in more than sixteen letters', 1793520000000, 0, null];
const dhlAnswers = {
  1000000001:{ shipments:[{ status:{ statusCode:'transit', description:'Arrived at facility', timestamp:'2026-11-01T08:00:00+08:00' }, events:[{ timestamp:'2026-11-01T08:00:00', description:'Arrived', statusCode:'transit', location:{ address:{ addressLocality:'LEIPZIG - DE' } } }, { timestamp:'bad time', status:'x', location:{ address:{ countryCode:'US' } } }, { timestamp:'2026-11-01T00:00:00Z' }] }] },
  1000000002:{ shipments:[{ status:{ statusCode:'delivered', description:'Shipment could not be delivered' } }] },
  1000000003:{ shipments:[{ status:{ statusCode:'unknown', status:'Something new' }, events:[] }] },
  1000000008:{ shipments:[{ status:{ statusCode:'transit' }, events:carrierTimes.flatMap(timestamp => [{ timestamp, description:'x' }, { timestamp, statusCode:'y' }, { timestamp, location:{ address:{ addressLocality:'A', countryCode:'B' } } }]) }] },
  1000000004:{ shipments:[] }, 1000000005:'not json', 1000000006:{ shipments:[{ status:{ statusCode:'pre-transit' } }] }, 1000000007:{ shipments:[{ status:{ description:'包裹已签收' } }] }
};
const fedexTrack = track => ({ output:{ completeTrackResults:[{ trackResults:[track] }] } });
const fedexAnswers = {
  200000000001:fedexTrack({ latestStatusDetail:{ code:'OD', statusByLocale:'On FedEx vehicle for delivery', scanLocation:{ city:'MEMPHIS', stateOrProvinceCode:'TN', countryName:'United States' } }, dateAndTimes:[{ type:'ACTUAL_PICKUP', dateTime:'2026-11-02T00:00:00-06:00' }, { type:'SOME_NEW_type', dateTime:'2026-11-03' }], scanEvents:[{ date:'2026-11-02T10:00:00-06:00', eventDescription:'Picked up', scanLocation:{ countryCode:'US' }, exceptionDescription:'late' }, { date:'2026-11-02T10:00:00-06:00', eventDescription:'Picked up', scanLocation:{ countryCode:'US' } }] }),
  200000000002:fedexTrack({ error:{ code:'NOTFOUND' } }), 200000000003:fedexTrack({ latestStatusDetail:{ code:'DL', description:'Delivery exception' } }), 200000000006:fedexTrack({ dateAndTimes:carrierTimes.map((dateTime, at) => ({ dateTime, type:['ACTUAL_DELIVERY', 'SHIP', 'ESTIMATED_DELIVERY', 'COMMITMENT', 'ANTICIPATED_TENDER', 'x', '', undefined][at % 8], description:at % 3 ? '' : 'd' })), scanEvents:[{ exceptionDescription:'late' }, { exceptionDescription:'late' }, { derivedStatus:'D', scanLocation:{ countryCode:'US' } }, { eventType:'PU' }] }),
  200000000004:{}, 200000000005:fedexTrack({ latestStatusDetail:{ code:'ZZ', derivedCode:'IT' } })
};
scenario('carriers', 'DHL, FedEx and TinyPNG, answered by local stand-ins', {
  seed:seedShop,
  env:{ OTS_DHL_TRACKING_ENDPOINT:side => `${side.values.dhl}/track/shipments`, OTS_FEDEX_API_HOST:side => side.values.fedex, TRADE_TINIFY_ENDPOINT:side => `${side.values.tinify}/shrink`, TINIFY_API_KEY:'made-up-tinify-key' },
  async prepare(pair) {
    await pair.standIn('dhl', ({ url }) => {
      const number = new URL(url, 'http://x').searchParams.get('trackingNumber');
      if (/^3000000\d{3}$/.test(number)) return { status:Number(number.slice(-3)), headers:number.endsWith('429') ? { 'Retry-After':'130' } : {}, body:{ title:'refused', detail:'made up' } };
      if (number.startsWith('5')) return { body:{ shipments:[{ status:{ statusCode:dhlCodes[number % 10], description:carrierTexts[Math.floor(number % 10000 / 10)] } }] } };
      if (number === '4000000000') return 'drop';
      if (number === '4000000001') return { cut:true };
      const coded = { 4000000002:['gzip', zlib.gzipSync], 4000000003:['br', zlib.brotliCompressSync], 4000000004:['deflate', zlib.deflateSync], 4000000005:['GZIP', zlib.gzipSync], 4000000006:['zstd', Buffer.from], 4000000007:['gzip', Buffer.from] }[number];
      if (coded) return { headers:{ 'Content-Encoding':coded[0] }, body:coded[1](JSON.stringify(dhlAnswers[1000000001])) };
      if (number === '4000000302') return { status:302, headers:{ Location:'/elsewhere' } };
      return { body:dhlAnswers[number] ?? { shipments:[] } };
    });
    let tokens = 0;
    await pair.standIn('fedex', ({ url, body }) => {
      if (url === '/oauth/token') return /refused/.test(body) ? { status:401, body:{ errors:[{ code:'NOT.AUTHORIZED' }] } } : { body:{ access_token:/empty/.test(body) ? '' : 'made-up-access-token', expires_in:++tokens > 6 ? 3600 : 60 } };
      const number = JSON.parse(body).trackingInfo[0].trackingNumberInfo.trackingNumber;
      if (number.startsWith('6')) return { body:fedexTrack({ latestStatusDetail:{ code:fedexCodes[number % 100], description:carrierTexts[Math.floor(number % 100000 / 100)] } }) };
      return /^2\d{8}5\d\d$/.test(number) ? { status:Number(number.slice(-3)), body:'<html>' } : { body:fedexAnswers[number] ?? {} };
    });
    pair.sides.forEach(side => { side.values.shrinks = 0; });
    await pair.standIn('tinify', ({ url, side }) => {
      if (url !== '/shrink') return { headers:{ 'Content-Type':url === '/odd' ? 'text/html' : 'image/webp; charset=x' }, body:url === '/big' ? Buffer.alloc(400, 1) : Buffer.from('small') };
      const turn = side.values.shrinks++;
      return [
        { status:201, headers:{ Location:`${side.values.tinify}/small`, 'Compression-Count':'7' }, body:{} }, { status:201, headers:{ 'Compression-Count':'8' }, body:{ output:{ url:`${side.values.tinify}/small` } } },
        { status:201, headers:{ Location:`${side.values.tinify}/big` } }, { status:201, headers:{ Location:'https://example.com/x' } }, { status:201, headers:{ Location:`${side.values.tinify}/odd` } }, { status:401, body:{ error:'x' } }, 'drop'
      ][turn % 7];
    });
  },
  async run(pair) {
    const track = (number, carrier = '') => pair.get(`/api/track?number=${encodeURIComponent(number)}${carrier && `&carrier=${carrier}`}`);
    await track('1000000001');
    await pair.post('/api/tracking-settings', { dhlApiEnabled:'是', dhlApiKey:'made-up-dhl', fedexApiEnabled:'是' });
    await track('200000000001');
    await pair.post('/api/tracking-settings', { fedexApiKey:'made-up-fedex', fedexApiSecret:'made up & secret=é' });
    for (const number of [...Object.keys(dhlAnswers), '3000000400', '3000000401', '3000000404', '3000000429', '3000000500', '4000000000', '4000000001', '4000000002', '4000000003', '4000000004', '4000000005', '4000000006', '4000000007', '4000000302', ...Object.keys(fedexAnswers), '200000000500']) await track(number);
    const every = (numbers, label) => Promise.all(numbers.map(number => pair.get(`/api/track?number=${number}`, { label:`${label} ${number}` })));
    await every(carrierTexts.map((_, at) => 5000000000 + at * 10), 'DHL text');
    await every(dhlCodes.flatMap((_, code) => [0, 9, 35, 44, 47, 60].map(at => 5000000000 + at * 10 + code)), 'DHL code');
    await every(fedexCodes.flatMap((_, code) => [44, 61].map(at => 600000000000 + at * 100 + code)), 'FedEx code');
    for (const number of ['1Z999AA10123456784', 'T1234567890', '123456789', ' dhl: 10 0000-0001 ', 'Fed Ex#200000000001', '', '---', 'x'.repeat(81), 'x'.repeat(41), '中文 1000000001']) await track(number);
    for (const carrier of ['DHL', 'fedex', 'ups', 'tnt', '%20dhl%20']) await track('200000000001', carrier);
    await pair.get('/api/track');
    await pair.get('/api/tracking-settings');
    for (const kind of ['dhl', 'fedex', 'all']) await pair.post('/api/api-status', { kind });
    await pair.post('/api/tracking-settings', { fedexApiSecret:'refused' });
    await track('200000000001');
    await pair.post('/api/api-status', { kind:'fedex' });
    await pair.post('/api/tracking-settings', { fedexApiSecret:'empty' });
    await track('200000000001');
    await pair.post('/api/tracking-settings', { dhlApiEnabled:'否', fedexApiEnabled:'否' });
    await track('200000000001');
    await track('1000000001');
    for (let turn = 0; turn < 8; turn++) await pair.post('/api/attachments', { orderId:'o1', fileName:`t${turn}.png`, data:`data:image/png;base64,${Buffer.alloc(300, turn).toString('base64')}`, compressed:turn % 2 === 0 }, { label:`tinify ${turn}` });
  }
});

// What a provider answers to a message that says only the number of the answer.
const aiAnswers = [
  { body:{ id:'gen-made-up', choices:[{ message:{ role:'assistant', content:'{"num":"S1"}' } }], usage:{ prompt_tokens:12, completion_tokens:3, cost:0.00012 } } },
  { body:{ choices:[{ text:' plain ' }], usage:{ prompt_tokens:'7' }, ok:false } },
  { body:{ choices:[{ message:{ content:'  ' } }] } },
  { body:{ choices:[] } },
  { body:{ choices:{ 0:{ text:'x' } } } },
  { body:{ error:{ message:'额度用完了' }, choices:[{ text:'x' }] } },
  { body:{ error:'in words' } },
  { body:{ errors:[{ message:'the first' }, { message:'the second' }] } },
  { body:{ error:{ code:5 }, message:'outside' } },
  { status:401, body:{ error:{ message:'bad key' } } },
  { status:429, headers:{ 'Retry-After':'3' }, body:{ message:'slow down' } },
  { status:500, body:'<html>' },
  { status:503, body:'' },
  { status:201, body:{ choices:[{ text:'x' }] } },
  { status:302, headers:{ Location:'/elsewhere' }, body:{ choices:[{ text:'x' }] } },
  { body:'not json' }, { body:'null' }, { body:'[1]' }, { body:'"text"' },
  'drop'
];
scenario('ai', 'recognition through an https stand-in for the provider', {
  seed:dir => seedShop(dir),
  env:{ NODE_EXTRA_CA_CERTS:side => side.values.authority },
  async prepare(pair) {
    const { authority, ...tls } = certificates(pair.root);
    pair.sides.forEach(side => { side.values.authority = authority; });
    await pair.standIn('ai', ({ body }) => aiAnswers[JSON.parse(body).messages[0]?.content] || aiAnswers[0], tls);
  },
  async run(pair) {
    const settings = more => pair.sides.map(side => ({ enabled:'是', provider:'custom', baseUrl:`${side.values.ai}/v1`, model:'made-up-model', apiKey:'sk-made-up-0001', ...(more ? more(side) : {}) }));
    const save = more => { const bodies = settings(more); return pair.post('/api/ai-settings', side => bodies[pair.sides.indexOf(side)]); };
    const ask = (content, more = {}, how = {}) => pair.post('/api/ai-chat', { purpose:'order', messages:[{ role:'user', content }], ...more }, { ...how, label:`AI ${content} ${JSON.stringify(more)}`.slice(0, 80) });
    await save();
    for (const at of aiAnswers.keys()) await ask(String(at));
    for (const more of [{ testOnly:true }, { testOnly:'yes', purpose:'x' }, { temperature:0.7 }, { temperature:'0.5' }, { temperature:'x' }, { temperature:null }, { purpose:5 }, { purpose:null }]) await ask('0', more);
    for (const messages of [undefined, [], [{ content:5 }, { role:0, content:null, name:'n' }], [{ role:'system', content:'中文😀\n"' }], Array.from({ length:65 }, () => ({ content:'x' })), [{ content:'x'.repeat(200001) }], [{ content:'😀'.repeat(100000) }]]) await pair.post('/api/ai-chat', { messages }, { label:`AI messages ${JSON.stringify(messages)}`.slice(0, 80) });
    await pair.post('/api/api-status', { kind:'ai' });
    await save(() => ({ provider:'zhipu' }));
    await save(side => ({ baseUrl:`${side.values.ai}/v1/chat/completions//` }));
    await ask('0');
    // Nobody there, and somebody whose certificate says another name.
    await save(() => ({ baseUrl:'https://127.0.0.1:9/v1' }));
    await ask('0');
    await save(side => ({ baseUrl:side.values.ai.replace('127.0.0.1', 'localhost') }));
    // Node goes on and lists the names in the certificate.
    const adjust = answer => { answer.message = answer.message.replace(/(certificate's altnames): .*/, '$1'); };
    await ask('0', {}, { adjust });
    await pair.post('/api/api-status', { kind:'ai' }, { adjust });
    await save(() => ({ enabled:'否' }));
    await ask('0');
    await pair.post('/api/api-status', { kind:'ai' });
    pair.files((dir, side) => write(dir, 'ai-settings.json', { enabled:'是', provider:'custom', baseUrl:`${side.values.ai}/v1`, model:'made-up-model' }));
    await ask('0', {}, { label:'AI without a key' });
    await pair.post('/api/api-status', { kind:'ai' }, { label:'AI test without a key' });
    await pair.get('/api/ai-usage');
  }
});

scenario('feishu', 'messages to the group through a stand-in for lark-cli', {
  seed:dir => { seedShop(dir); write(dir, 'feishu-settings.json', feishuFile, 0o600); },
  env:larkEnv,
  async prepare(pair) { pair.values = { reply:lark(pair) }; },
  async run(pair) {
    const { reply } = pair.values;
    const sent = { stdout:'{"ok":true,"data":{"message_id":"om_1","create_time":"2026-11-05 10:00:00"}}' };
    await save(pair, data => {
      Object.assign(data.customers['Alice Baker'], { address:'1 Road\r\n# Title\n- item\n1. first\n---\n\n<b> *x* _y_ [z](u) ~ | \\ `c` \u202e\u0007', email:' a@example.com ' });
      Object.assign(data.orders[0], { amount:1234567.895, orderDetail:'10 盒\n  20 盒 ', note:'', paymentChannel:'Stripe', attachments:[{ fileUrl:'/attachments/o1/pay.png' }, { fileUrl:'/attachments/none.png' }, { fileUrl:'/attachments/o1/a.avif' }, { link:'x' }] });
      data.orders.push(order('o6', 'K6', '', { amount:0, currency:'', orderDetail:['a', 'b'] }));
    });
    pair.files(dir => write(dir, 'attachments/o1/a.avif', 'avif'));
    await pair.get('/api/feishu-settings');
    await pair.get('/api/order-notification?orderId=o1');
    for (const orderId of ['none', '', 'o3', 'o4', 5]) await pair.post('/api/order-notification', { orderId });
    await pair.get('/api/order-notification');
    // Every kind of failure, then the message goes through, then again although it is already there.
    for (const [index, failure] of [
      { stderr:'{"ok":false,"error":{"code":99991672,"message":"missing scope"}}', code:1 }, { stdout:'{"ok":false,"error":{"code":230002}}' }, { stderr:'Error: profile "X" not found', code:1 }, { stderr:'log line\n{"error":{"type":"authentication"}}', code:3 },
      { stdout:'{"ok":false,"error":{"message":"too many requests"}}', code:1 }, { stderr:'dial tcp: i/o timeout', code:1 }, { stdout:'gibberish', code:0 }, { hang:true }
    ].entries()) {
      reply(failure);
      await pair.post('/api/order-notification', { orderId:'o2' }, { label:`order message, failure ${index + 1}` });
    }
    await pair.get('/api/order-notification?orderId=o2');
    reply({ stdout:'{"ok":true,"data":{"image_key":"img_1","message_id":"om_1","create_time":"2026-11-05 10:00:00"}}' });
    await pair.post('/api/order-notification', { orderId:'o1' });
    await pair.post('/api/order-notification', { orderId:'o1' });
    await pair.get('/api/order-notification?orderId=o1');
    reply({ stdout:'{"ok":true}' });
    await pair.post('/api/order-notification', { orderId:'o6' });
    await pair.get('/api/data');
    await pair.get('/api/feishu-settings');
    await pair.post('/api/feishu-test', '');
    reply({ stderr:'{"error":{"message":"no permission"}}', code:1 });
    await pair.post('/api/feishu-test', {});
    // A message that was on its way when the app closed.
    pair.sql("UPDATE notification_deliveries SET status = 'sending', started_at = '2026-11-01T00:00:00.000Z' WHERE order_id = 'o2'");
    await pair.get('/api/order-notification?orderId=o2');

    const brief = (more = {}) => ({ on:true, time:'00:00', briefs:[{ date:later(0), title:'今天 <b>', rows:[{ icon:'💰', title:'收款', amount:'US$1', lines:['K1 *Alice*', '', 5] }, { title:'任务', lines:'x' }, null] }, { date:'bad' }, null], ...more });
    for (const body of [{ on:false }, {}, brief({ time:'9:00' }), brief({ time:'23:59', changed:true })]) await pair.post('/api/daily-brief', body);
    reply({ stdout:'{"ok":false,"error":{"message":"card is not supported"}}', code:1 });
    await pair.post('/api/daily-brief', brief());
    await pair.until('/api/daily-brief', json => json.status === 'failed');
    pair.files(dir => fs.rmSync(path.join(dir, 'daily-brief.json')));
    await pair.restart();
    reply(sent);
    await pair.post('/api/daily-brief', brief());
    await pair.until('/api/daily-brief', json => json.status === 'sent');
    await pair.post('/api/daily-brief', brief());
    pair.files(dir => fs.rmSync(path.join(dir, 'feishu-settings.json')));
    await pair.post('/api/order-notification', { orderId:'o2' });
    await pair.post('/api/feishu-test', {});
    await pair.get('/api/feishu-settings');
  }
});

scenario('laicai', 'the company login and the order sync, answered by a stand-in for 来财', {
  seed:seedShop,
  env:{ TRADE_LOGIN_REQUIRED:'1', TRADE_LOGIN_ALLOWED_EMAILS:'boss@example.com, Second@Example.com', TRADE_LAICAI_URL:side => side.values.url, TRADE_LAICAI_SYNC_DELAY_MS:'100' },
  async prepare(pair) {
    await pair.each(async side => {
      side.values.laicai = await startLaicai();
      side.values.url = side.values.laicai.url;
      side.ports.set(Number(new URL(side.values.url).port), 'laicai');
      pair.standIns.push(() => side.values.laicai.close());
    });
  },
  async run(pair) {
    const stand = work => pair.sides.forEach(side => work(side.values.laicai));
    // Before the login every route is closed, also one that does not exist.
    for (const route of ['/api/data', '/api/revision', '/api/none', '/api/subscriptions', '/api/ai-settings', '/attachments/o1/pay.png']) await pair.get(route);
    for (const route of ['/api/save', '/api/none', '/api/costs/save', '/api/restore-backup']) await pair.post(route, {});
    for (const [route, auth] of [['/api/login', true], ['/api/login', false], ['/', true], ['/api/health', true]]) await pair.get(route, { auth });
    await pair.post('/api/ui-prefs', { set:{ theme:'dark' } });
    for (const email of ['', 'x', 'a@bc', 'a@b.', 'a@.b', 'a@b.c', 'stranger@example.com', ' BOSS@example.com ', `${'x'.repeat(250)}@example.com`, 5]) await pair.post('/api/login/code', { email });
    for (const [email, code] of [['stranger@example.com', '123456'], ['boss@example.com', '12345'], ['boss@example.com', ' 12 34 56 ']]) await pair.post('/api/login/verify', { email, code });
    await pair.get('/api/login?check=1');
    await pair.get('/api/laicai-sync');
    for (const body of [{ on:'x' }, {}, { on:false }]) await pair.post('/api/laicai-sync/switch', body);
    await pair.post('/api/laicai-sync/trial', '');
    await pair.post('/api/laicai-sync/switch', { on:true });
    await pair.get('/api/laicai-sync?order=o1');
    await pair.get('/api/laicai-sync?order=none');
    // Orders made after the switch: one that goes through, and one for each question 来财 can ask.
    const answers = {
      s2:{ status:'customer_choice', candidates:[{ id:'c1', name:'A', where:'live' }, { id:'c2', name:'B', where:'trash' }] }, s3:{ status:'possible_duplicate', candidates:[{ id:'x' }] },
      s4:{ status:'conflict', conflicts:[{ field:'amount', lai:5, ots:6 }, { field:'paid_amount', lai:1, ots:2, locked:true }] }, s5:{ status:'refused', message:'不收' }, s6:{ status:'refused', error:'num_taken', message:'重号' }, s7:{ status:'removed' }, s8:{ status:'nonsense' }
    };
    stand(laicai => { laicai.rule = sent => (sent.pick || sent.create_anyway || sent.use_ots || sent.keep_lai ? null : answers[sent.id] || null); });
    pair.files(dir => { write(dir, 'attachments/s1/a.png', Buffer.from(png, 'base64')); write(dir, 'attachments/s1/b.avif', 'avif bytes'); });
    await save(pair, data => {
      for (let number = 1; number <= 8; number++) {
        data.orders.push(order(`s${number}`, `S${number}`, number % 2 ? 'Alice Baker' : 'bob lee', {
          createdAt:later(-3), amount:100.5 * number, note:' n ', urgentOrder:number === 2, items:[{ name:'货', spec:'8mm', qty:10, unit:'盒' }, { qty:'5' }, null], shipments:[{ trackingNumber:'1000000001', carrier:'DHL', shippedAt:'2026-11-05 x' }, {}],
          attachments:number === 1 ? [{ name:'图 1.png', fileUrl:'/attachments/s1/a.png' }, { fileUrl:'/attachments/s1/b.avif' }, { fileUrl:'/attachments/s1/none.png' }, { link:'https://example.com' }] : []
        }));
      }
      data.orders.push(order('o14', 'DEMO', 'Alice Baker'), order('bad id', 'BAD', 'Alice Baker'), order('s9', 'S9', 'Alice Baker', { stage:'quote' }));
    });
    await pair.until('/api/laicai-sync', (json, side) => json.asks?.length >= 6 && json.sent === 1 && side.values.laicai.pictures.length === 1 && json.pictures?.length === 1);
    for (let number = 1; number <= 9; number++) await pair.get(`/api/laicai-sync?order=s${number}`);
    for (const body of [{ id:'s2', choice:'customer', customerId:'c2' }, { id:'s2', choice:'customer', customerId:'c1' }, { id:'s3', choice:'create' }, { id:'s4', choice:'ots' }, { id:'s6', choice:'same' }, { id:'s1', choice:'same' }, {}]) {
      // One at a time: how many orders travel in one call depends on how fast the answers follow each other.
      await pair.post('/api/laicai-sync/answer', body, { label:`answer ${JSON.stringify(body)}`, quiet:['s2', 's3', 's4', 's6'].includes(body.id) });
      if (body.id) await pair.until(`/api/laicai-sync?order=${body.id}`, json => json.order.state !== 'pending');
    }
    await pair.until('/api/laicai-sync', json => json.asks.length === 2 && json.asks.every(entry => ['bad id', 's5'].includes(entry.id)));
    stand(laicai => { laicai.rule = () => null; });
    // From here on every order gets through. The answers count what is on its way, so they are compared once nothing moves:
    // first the retries that change nothing, then the one that sends something.
    const still = test => pair.until('/api/laicai-sync', (json, side) => !json.moving && test(json, side));
    await still(json => json.asks.length === 2);
    for (const body of [{ id:'o1' }, { id:'none' }, {}, '', { id:'s5' }]) await pair.post('/api/laicai-sync/retry', body, { quiet:body.id === 's5' });
    await still(json => json.asks.length === 1);
    await save(pair, data => { data.orders = data.orders.filter(item => item.id !== 's1'); data.orders.find(item => item.id === 's2').amount = 1; data.orders.find(item => item.id === 's3').stage = 'quote'; });
    await still((json, side) => json.deleted.length === 1 && side.values.laicai.orders.get('s2').order.amount === 1);
    await pair.post('/api/laicai-sync/trial', '');
    for (const [told, problem] of [[{ status:403, data:{ ok:false, error:'forbidden' } }, 'not_admin'], [{ status:426, data:{ ok:false } }, 'old_version'], [{ status:401, data:{ ok:false } }, 'login'], [{ status:502, data:{} }, 'offline']]) {
      stand(laicai => { laicai.reply = () => told; });
      await pair.post('/api/laicai-sync/trial', '');
      await pair.get('/api/laicai-sync', { label:`the sync after ${problem}` });
      stand(laicai => { laicai.reply = () => null; });
      await pair.post('/api/laicai-sync/switch', { on:true }, { quiet:true });
      await still(json => !json.problem || json.problem === 'offline');
    }
    await pair.snapshot('the sync');
    // The data is swapped for a file, then for a backup: the sync stops until someone turns it on again.
    await save(pair, () => undefined, { customerInference:false });
    await pair.get('/api/laicai-sync');
    await pair.get('/api/backups', { quiet:true });
    await pair.post('/api/restore-backup', side => ({ name:side.last.backups.at(-1).name }), { fresh:true });
    await pair.get('/api/laicai-sync');
    await pair.post('/api/laicai-sync/switch', { on:false });
    stand(laicai => { laicai.token = 'M'.repeat(43); });
    await pair.restart();
    await pair.get('/api/login?check=1');
    await pair.get('/api/data');
    await pair.post('/api/login/logout');
    await pair.get('/api/data');
    // An order 来财 gives no clear answer for goes along with every next call, as often as there is time for. So: the
    // trials and the first call as they were, then each version of each order that was sent, order by order.
    // The orders of one call go by the millisecond they were noted in, so those are put in order here as well.
    pair.sides.forEach(side => {
      const { calls } = side.values.laicai;
      calls.filter(call => call.kind === 'orders' && !call.body.dry_run).forEach(call => call.body.orders.sort((a, b) => (a.id < b.id ? -1 : 1)));
      const headers = call => side.normalize(JSON.stringify({ ...call.headers, 'content-length':'' }));
      const real = calls.filter(call => call.kind === 'orders' && !call.body.dry_run);
      calls.filter(call => call.kind !== 'orders' || call.body.dry_run || call === real[0]).sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
        .forEach(call => side.outbound.push(JSON.stringify([call.kind, call.name, headers(call), call.body])));
      side.outbound.push(...new Set(real.map(headers)));
      const versions = new Map();
      real.flatMap(call => call.body.orders).forEach(sent => versions.set(sent.id, (versions.get(sent.id) || new Set()).add(JSON.stringify(sent))));
      [...versions].sort(([a], [b]) => (a < b ? -1 : 1)).forEach(([, sent]) => side.outbound.push(...sent));
    });
  }
});

scenario('whatsapp', 'the program Chrome starts, on the same database', {
  seed:seedShop,
  async run(pair) {
    const chat = { account:'me@c.us', chatId:'15550100100@c.us' };
    await pair.host('status', {});
    for (const payload of [{ phone:'+1 (555) 010-0100' }, { phone:'0015550100200' }, { phone:'123' }, { query:'b' }, { query:'BO' }, { query:'zoë' }, { query:'ünal' }, { query:'x'.repeat(101) }, { ...chat, query:'alice' }]) await pair.host('search', payload);
    for (const payload of [{ ...chat, customer:'Alice Baker', title:' A ' }, { ...chat, customer:'Bob Lee' }, { ...chat, customer:'Nobody' }, { ...chat, chatId:'x@g.us', customer:'Alice Baker' }, { ...chat, chatId:'x@y', customer:'Alice Baker' }, { customer:'Alice Baker' }]) await pair.host('bind', payload);
    const message = (id, more = {}) => ({ id, direction:'in', kind:'text', text:`text ${id}`, timestamp:'10:00', ...more });
    await pair.host('sync', { ...chat, messages:Array.from({ length:60 }, (_, index) => message(`m${index}`, { direction:index % 2 ? 'in' : 'out' })) });
    await pair.host('sync', { ...chat, messages:[message('m1'), message('n1', { text:'', kind:'other', timestamp:'' }), message('n1', { kind:'image' }), message('n2', { text:' 😀\n ' })] });
    for (const messages of [[message('x', { direction:'up' })], [message('x', { kind:'poem' })], [null], 'x', Array.from({ length:101 }, (_, index) => message(`k${index}`)), [message('')]]) await pair.host('sync', { ...chat, messages });
    await pair.host('sync', { account:'me@c.us', chatId:'1@lid', messages:[] });
    await pair.host('delete', {});
    for (const query of ['customer=Alice%20Baker', 'customer=Alice%20Baker&before=20', 'customer=Alice%20Baker&before=x', 'customer=Nobody', 'customer=', '']) await pair.get(`/api/whatsapp/messages?${query}`);
    pair.files(dir => write(dir, 'restore-pending.json', '{}'));
    await pair.host('status', {});
    pair.files(dir => fs.rmSync(path.join(dir, 'restore-pending.json')));
    await pair.host('status', {}, { env:{ TRADE_APP_DATA_DIR:'/none' } });
    // Each text at its limit and one over, no more than 30 customers found, a request over 4 MB.
    for (const [name, most] of [['account', 100], ['chatId', 160], ['customer', 300], ['title', 300]]) for (const length of [0, most, most + 1]) {
      const end = name === 'chatId' ? '@lid' : '';
      await pair.host('bind', { ...chat, customer:'Alice Baker', [name]:length ? 'x'.repeat(length - end.length) + end : '' });
    }
    for (const [name, most] of [['id', 400], ['text', 20000], ['timestamp', 200]]) for (const length of [most, most + 1]) await pair.host('sync', { ...chat, messages:[message('long', { [name]:'x'.repeat(length) })] });
    pair.sql(`BEGIN; ${Array.from({ length:35 }, (_, index) => `INSERT INTO customers(name, data_json) VALUES('Many ${index}', '{}');`).join('')} COMMIT`);
    await pair.host('search', { query:'many' });
    await pair.host('sync', { ...chat, messages:[message('huge', { text:'x'.repeat(4 * 1024 * 1024) })] });
    // A folder without the marker, with another database's, and a database nobody has filled yet.
    const marker = dir => path.join(dir, 'sqlite-storage.json');
    pair.files(dir => fs.renameSync(marker(dir), `${marker(dir)}.kept`));
    await pair.host('status', {});
    pair.files(dir => write(dir, 'sqlite-storage.json', { databaseId:'another-database', initializedAt:'2026-01-01T00:00:00.000Z' }));
    await pair.host('status', {});
    pair.files(dir => fs.renameSync(`${marker(dir)}.kept`, marker(dir)));
    pair.sql("UPDATE metadata SET key = 'not yet' WHERE key = 'initialized'");
    await pair.host('status', {});
    pair.sql("UPDATE metadata SET key = 'initialized' WHERE key = 'not yet'; DELETE FROM customers WHERE name LIKE 'Many %'");
    await pair.get('/api/data');
  }
});

// A database as an earlier version left it: orders without ids of their customers, no newer tables or columns.
function oldDatabase(dir, extra = () => {}) {
  const db = new DatabaseSync(path.join(dir, 'trade-order-system.sqlite'));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE orders (id TEXT PRIMARY KEY, bucket TEXT NOT NULL CHECK(bucket IN ('orders','trashOrders','deletedOrders')), position INTEGER NOT NULL, num TEXT NOT NULL DEFAULT '', client TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '', order_month TEXT NOT NULL DEFAULT '', stage TEXT NOT NULL DEFAULT '', amount REAL NOT NULL DEFAULT 0, paid_amount REAL NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'USD', tracking_number TEXT NOT NULL DEFAULT '', carrier TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '', data_json TEXT NOT NULL);
    CREATE TABLE customers (name TEXT PRIMARY KEY, country TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '', data_json TEXT NOT NULL);
    CREATE TABLE order_attachments (id INTEGER PRIMARY KEY, order_id TEXT);
    CREATE TABLE notification_deliveries (order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE, channel TEXT NOT NULL DEFAULT 'feishu_group', status TEXT NOT NULL CHECK(status IN ('sending','sent','failed')), idempotency_key TEXT NOT NULL, started_at TEXT NOT NULL DEFAULT '', sent_at TEXT NOT NULL DEFAULT '', message_id TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '');
    CREATE TABLE subscriptions (id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', amount REAL NOT NULL CHECK(amount > 0), currency TEXT NOT NULL CHECK(currency IN ('CNY','USD')), cycle_months INTEGER NOT NULL, start_date TEXT NOT NULL, category TEXT NOT NULL, color TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('active','cancelled')), ends_on TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, extra_json TEXT NOT NULL DEFAULT '{}');
    INSERT INTO subscriptions VALUES('sub-old-0001','Old','',9.9,'USD',1,'2026-01-01','工具效率','#ff00ff','active','','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','{}'), ('sub-old-0002','"><b>','',5,'CNY',12,'soon','x','red','cancelled','','','','not json');
    CREATE TABLE alibaba_costs (id TEXT PRIMARY KEY, kind TEXT, name TEXT, amount REAL, starts_on TEXT, ends_on TEXT, paid_on TEXT, note TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO alibaba_costs VALUES('cost-old-0001','base','问鼎 2025',100,'2025-01-01','2025-12-31','','','2025-01-01T00:00:00.000Z','2025-01-01T00:00:00.000Z');
    CREATE TABLE alibaba_ad_months (month TEXT PRIMARY KEY, amount REAL, updated_at TEXT);
    INSERT INTO alibaba_ad_months VALUES('2025-05',12.5,'2025-06-01T00:00:00.000Z'), ('2025-06',0,'x');
  `);
  const meta = db.prepare('INSERT INTO metadata VALUES(?, ?)');
  for (const [key, value] of [['initialized', '1'], ['revision', '41'], ['database_id', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'], ['app', 'trade-order-system'], ['payload_version', '3']]) meta.run(key, value);
  const put = db.prepare('INSERT INTO orders(id, bucket, position, num, client, amount, data_json) VALUES(?, ?, ?, ?, ?, ?, ?)');
  const data = shop();
  for (const bucket of ['orders', 'trashOrders', 'deletedOrders']) data[bucket].forEach((item, position) => { delete item.customerId; put.run(item.id, bucket, position, item.num, item.client, Number(item.amount) || 0, JSON.stringify(item)); });
  const customer = db.prepare('INSERT INTO customers(name, data_json) VALUES(?, ?)');
  for (const [name, profile] of Object.entries(data.customers)) { if (name !== 'Bob Lee') delete profile.id; customer.run(name, JSON.stringify(profile)); }
  extra(db);
  db.close();
  write(dir, 'attachments/o1/pay.png', 'pay-bytes');
}
const readOld = async pair => { for (const route of ['/api/health', '/api/data', '/api/subscriptions', '/api/costs', '/api/my-tasks', '/api/backups']) await pair.get(route); };
scenario('upgrade', 'a database from an earlier version', { seed:dir => oldDatabase(dir), async run(pair) { await readOld(pair); await save(pair, data => { data.orders[0].note = 'x'; }); await pair.restart(); await readOld(pair);
  // Only the orders lack the ids, then only a profile that has no orders.
  for (const sql of ["UPDATE orders SET data_json = json_remove(data_json, '$.customerId')", "UPDATE customers SET data_json = json_remove(data_json, '$.id') WHERE name = 'Zoë Ünal'"]) {
    await pair.stop();
    await pair.freshSecond();
    pair.sql(sql);
    await pair.start();
    await readOld(pair);
    await pair.snapshot(sql);
  }
} });
// Each version of the tables there has been, as today's server finds it: at a start, and in a backup from back then.
const readAllStores = async pair => { await readOld(pair); await pair.get('/api/laicai-sync'); await pair.get('/api/whatsapp/messages?customer=Alice%20Baker'); await pair.get('/api/order-notification?orderId=o1'); await pair.get('/api/ai-usage'); };
// turn: what tells this time from the one before.
const writeAllStores = async (pair, turn = 9) => {
  await save(pair, data => { data.orders[0].note = 'x'; data.orders[1].client = 'Bob Renamed'; if (data.customers['Bob Lee']) { data.customers['Bob Renamed'] = { ...data.customers['Bob Lee'], client:'Bob Renamed' }; delete data.customers['Bob Lee']; } });
  await pair.post('/api/subscriptions/save', { item:{ id:`sub-fixed-000${turn}`, name:'New', amount:5, currency:'TRY', cycleUnit:'day', cycleCount:7, startDate:'2026-06-01', category:'软件', paymentMethod:'App Store 土耳其区', provider:'P', autoRenew:false } });
  await pair.post('/api/costs/save', { book:'platform', item:{ id:`cost-fixed-000${turn}`, kind:'top', per:'total', name:'New', amount:5, startsOn:'2026-06-01', endsOn:'2026-06-30', auctionOn:'2026-05-20', clicks:7 } });
  await pair.post('/api/my-tasks/save', { task:{ id:`task-fixed-000${turn}`, title:'New', dueOn:'2026-06-01', dueTime:'09:30', repeat:'weekly', priority:2, subtasks:[{ id:'step-0009', title:'一' }] } });
};
for (const half of [0, 1]) scenario(`old versions ${half + 1}`, 'the databases earlier releases left behind, opened and restored', {
  seed:seedShop,
  async run(pair) {
    for (const version of oldVersions().filter((_, index) => index % 2 === half)) {
      const label = `${version}: `;
      const start = pair.differences.length;
      await pair.restart({ between:() => pair.files(dir => { for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive:true }); writeOldDatabase(dir, version); }) });
      await readAllStores(pair);
      await writeAllStores(pair);
      await pair.restart();
      await readAllStores(pair);
      // Now the data is today's, and the old database comes back as a backup.
      const name = 'trade-order-data-20260601-080000.sqlite';
      pair.files(dir => { fs.mkdirSync(path.join(dir, 'old')); writeOldDatabase(path.join(dir, 'old'), version); fs.renameSync(path.join(dir, 'old/trade-order-system.sqlite'), path.join(dir, 'backups', name)); fs.rmSync(path.join(dir, 'old'), { recursive:true }); });
      await pair.post('/api/backup-preview', { name });
      await pair.post('/api/restore-backup', { name }, { fresh:true });
      await readAllStores(pair);
      await writeAllStores(pair);
      await pair.snapshot('the restore');
      for (let at = start; at < pair.differences.length; at++) pair.differences[at] = label + pair.differences[at];
    }
  }
});
scenario('broken start', 'folders the server must not write to, and what it says about them', {
  seed:dir => { oldDatabase(dir); write(dir, 'sqlite-storage.json', { databaseId:'another-database', initializedAt:'2026-01-01T00:00:00.000Z' }); },
  async run(pair) {
    const refused = async () => {
      await readOld(pair);
      await pair.post('/api/save', { state:{ data:{ orders:[] } }, baseRevision:0 });
      for (const route of ['/api/subscriptions/save', '/api/costs/save', '/api/my-tasks/save']) await pair.post(route, {});
      await pair.get('/api/laicai-sync');
      await pair.get('/api/whatsapp/messages?customer=x');
      await pair.get('/api/order-notification?orderId=o1');
      await pair.get('/api/feishu-settings');
      await pair.diskUsage();
      await pair.post('/api/manual-backup', {});
    };
    await refused();
    // The marker is another database's: a backup chosen by hand still brings the data back.
    pair.files(dir => { const other = path.join(dir, 'backups', 'trade-order-data-20260901-080000-abcdef.sqlite'); fs.mkdirSync(path.join(dir, 'other')); oldDatabase(path.join(dir, 'other'), db => db.exec("UPDATE metadata SET value = '7' WHERE key = 'revision'")); fs.renameSync(path.join(dir, 'other', 'trade-order-system.sqlite'), other); fs.rmSync(path.join(dir, 'other'), { recursive:true }); });
    // Its database is kept as it is, with what is in the log beside it.
    pair.files(dir => write(dir, 'trade-order-system.sqlite-wal', 'a log nobody can read'));
    await pair.post('/api/restore-backup', { name:'trade-order-data-20260901-080000-abcdef.sqlite' }, { fresh:true });
    await readOld(pair);
    for (const change of [
      dir => fs.rmSync(path.join(dir, 'trade-order-system.sqlite')),
      dir => write(dir, 'trade-order-system.sqlite', 'this is not a database, not at all'),
      dir => { fs.rmSync(path.join(dir, 'trade-order-system.sqlite')); fs.rmSync(path.join(dir, 'sqlite-storage.json')); fs.rmSync(path.join(dir, 'backups'), { recursive:true }); fs.rmSync(path.join(dir, 'migration-archive'), { recursive:true, force:true }); write(dir, 'trade-order-data.json', '{"data":{"orders":[{"id":""}]}}'); },
      dir => write(dir, 'trade-order-data.json', '{ broken'),
      dir => write(dir, 'trade-order-data.json', '{"orders":[{"id":1,"num":5,"client":"No envelope","amount":"7"}],"customers":{"No envelope":{},"10":{"a":1},"2":{}}}')
    ]) {
      await pair.restart({ between:() => pair.files(change) });
      await refused();
    }
    await readOld(pair);
  }
});
scenario('missing database', 'the database is gone: what still says there was one, and what does not', {
  seed:dir => { oldDatabase(dir); write(dir, 'trade-order-data.json', '{"data":{"orders":[{"id":"o9","num":"9","client":"From the file","amount":5}]}}'); },
  async run(pair) {
    // Everything that tells of a database goes first, then each trace comes on its own.
    const empty = dir => fs.readdirSync(dir).filter(name => /^(trade-order-system|sqlite-storage|backup|migration)/.test(name)).forEach(name => fs.rmSync(path.join(dir, name), { recursive:true, force:true }));
    const trace = (name, text = 'x') => dir => { empty(dir); write(dir, name, text); };
    for (const [name, change] of [
      ['a backup', trace('backups/trade-order-data-20260901-080000-abcdef.sqlite')],
      ['an old backup and a file of someone else', dir => { trace('backups/trade-order-data-20260901-080000.json')(dir); write(dir, 'backups/other.sqlite', 'x'); }],
      ['an imported file', trace('migration-archive/trade-order-data-1.json', '{}')],
      ['something else in the archive', trace('migration-archive/notes.txt')],
      ['a database set aside', trace('trade-order-system.sqlite.failed-20260901')],
      ['the marker', trace('sqlite-storage.json', { databaseId:'another-database' })],
      ['nothing', empty]
    ]) {
      await pair.restart({ between:() => pair.files(change) });
      for (const route of ['/api/health', '/api/data', '/api/backups']) await pair.get(route, { label:`${name}: GET ${route}` });
    }
  }
});
scenario('two servers', 'the lock on the data folder, and a port someone else has', {
  seed:seedShop,
  async run(pair) {
    await pair.startAnother('a second server on the same folder');
    await pair.get('/api/revision');
    // Its folder is free, its port is not.
    await pair.stop();
    const taken = net.createServer();
    await new Promise(resolve => taken.listen(0, '127.0.0.1', resolve));
    await pair.startAnother('a port in use', side => { side.ports.set(taken.address().port, 'taken'); return taken.address().port; });
    await new Promise(resolve => taken.close(resolve));
    await pair.snapshot('the refused start');
    // Locks nobody holds: not a lock, a process that is gone, one that is something else, this file's own reader.
    for (const lock of ['', '{', 'null', '{"pid":"x"}', '{"pid":-1}', '{"pid":4194303}', { pid:process.pid, ppid:process.ppid }, { pid:1 }]) {
      pair.files(dir => write(dir, 'server.lock', lock));
      await pair.start();
      await pair.get('/api/revision', { label:`started over the lock ${JSON.stringify(lock).slice(0, 12)}` });
      await pair.stop();
    }
    // A lock that is someone else's by the time the server stops stays.
    await pair.start();
    pair.files(dir => write(dir, 'server.lock', { pid:1 }));
    await pair.stop();
    await pair.snapshot('the end of the lock');
    pair.files(dir => fs.rmSync(path.join(dir, 'server.lock')));
    await pair.start();
  }
});

scenario('hand-over', 'Node starts the data, the other program goes on, Node takes it back, twice', {
  seed:seedShop,
  env:{ TRADE_ATTACHMENT_CLEANUP_DELAY_MS:'50', TRADE_ATTACHMENT_CLEANUP_GAP_MS:'0' },
  async run(pair) {
    // Side A stays with its program, side B changes at each start. A backup of the turn before is restored in the next.
    const [, second] = pair.sides;
    const other = second.bin;
    for (const [turn, bin] of ['', other, '', other, ''].entries()) {
      await pair.stop();
      second.bin = bin;
      await pair.start();
      await readAllStores(pair);
      await writeAllStores(pair, turn);
      await pair.post('/api/attachments', { orderId:'o1', fileName:`turn ${turn}.png`, data:image, thumbData:image, thumbMimeType:'image/png' });
      await save(pair, data => { data.orders[0].attachments = [...(data.orders[0].attachments || []), { name:`turn ${turn}`, time:'2026-11-03 10:00', fileUrl:'/attachments/o1/pay.png' }]; data.orders[0].turn = turn; });
      await pair.host('bind', { account:'me', chatId:`1555010010${turn}@c.us`, customer:'Alice Baker', title:`Turn ${turn}` });
      if (turn) await pair.post('/api/restore-backup', side => ({ name:side.values.backup }), { fresh:true });
      await pair.post('/api/manual-backup', {}, { fresh:true });
      pair.sides.forEach(side => { side.values.backup = side.last.name; });
      await readAllStores(pair);
      await sleep(200);
      await pair.snapshot(`turn ${turn + 1}`);
    }
  }
});
scenario('interrupted restore', 'the server dies in the middle of a restore and starts again', {
  seed:seedShop,
  async run(pair) {
    await pair.post('/api/manual-backup', {}, { fresh:true });
    await pair.get('/api/backups');
    pair.sides.forEach(side => { side.values.backup = side.last.backups[0].name; });
    await save(pair, data => { data.orders[0].note = 'newer than the backup'; });
    for (const fault of ['fail:installed', 'kill:displaced', 'kill:installed', 'kill:committed']) {
      await pair.restart({ fault });
      await pair.post('/api/restore-backup', side => ({ name:side.values.backup }), { fresh:true, label:`restore with ${fault}` });
      if (fault.startsWith('kill')) await pair.snapshot(fault);
      await pair.restart();
      await readAll(pair);
      await save(pair, data => { data.orders[0].note = `after ${fault}`; });
    }
  }
});
scenario('empty', 'a first start without any data, and the example data the app brings', {
  async run(pair) { await readAll(pair); await save(pair); for (const route of ['/api/subscriptions', '/api/costs', '/api/my-tasks']) await pair.get(route); await pair.diskUsage(); }
});

// ---- a long run of random steps ----
// The same seed gives the same steps on every machine.
function dice(seed) {
  let state = seed >>> 0;
  const next = () => { state = state + 0x6d2b79f5 >>> 0; let t = Math.imul(state ^ state >>> 15, 1 | state); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  return { below:count => Math.floor(next() * count), pick:list => list[Math.floor(next() * list.length)], chance:part => next() < part };
}
const oddValues = [0, -0, 5, 0.1, 1 / 3, 1e21, 1e-7, 123456789.125, 2 ** 53 + 2, null, true, false, '', ' ', '0', '12.50', '1e3', '-3', 'text', '中文，标点', '\ud83d', '😀', 'a\u0000b', 'line\nbreak', '"quotes" \\', '\u2028', '__proto__', [], {}, [1, [2, null]], { 10:'a', 2:'b', z:{ y:1 } }];
const names = ['Alice Baker', 'Bob Lee', 'Zoë Ünal', 'alice baker', '10', '2', 'constructor', 'Čapek', '阿里', 'A', 'Zed', '😀 Shop'];
const fields = ['num', 'client', 'country', 'orderMonth', 'stage', 'amount', 'paidAmount', 'currency', 'trackingNumber', 'carrier', 'updated', 'note', 'items', 'payments', 'attachments', 'customerId'];
function changeState(data, roll, count) {
  const lists = [data.orders, data.trashOrders, data.deletedOrders];
  const some = () => { const list = roll.pick(lists.filter(item => item.length)); return list ? [list, roll.below(list.length)] : [null, 0]; };
  for (let left = 1 + roll.below(4); left; left--) {
    const [list, at] = some();
    switch (roll.below(12)) {
      case 0: case 1: data.orders.splice(roll.below(data.orders.length + 1), 0, order(`r${count}-${left}`, roll.chance(0.9) ? `R${count}-${left}` : '', roll.pick(names), { amount:roll.below(100000) / 100, paidAmount:roll.below(1000), stage:roll.pick(['quote', 'production', 'balance', 'shipment', 'done']) })); break;
      case 2: case 3: case 4: if (list) { const key = roll.pick(fields); const value = roll.pick(oddValues); if (value === undefined) delete list[at][key]; else list[at][key] = value; } break;
      case 5: if (list) roll.pick(lists).push(...list.splice(at, 1)); break;
      case 6: if (list && roll.chance(0.5)) list.splice(at, 1); break;
      case 7: data.customers[roll.pick(names)] = { client:'x', ...(roll.chance(0.7) ? { id:`cust-${roll.below(8)}xxxx` } : {}), [roll.pick(['email', 'phone', 'note', 'country'])]:roll.pick(oddValues) }; break;
      case 8: { const [from, to] = [roll.pick(Object.keys(data.customers).concat('x')), roll.pick(names)]; if (data.customers[from] && from !== to) { data.customers[to] = data.customers[from]; delete data.customers[from]; if (roll.chance(0.8)) lists.flat().forEach(item => { if (item && item.client === from) item.client = to; }); } break; }
      case 9: delete data.customers[roll.pick(names)]; break;
      case 10: data[roll.pick(['doneTasks', 'extra', '7', 'profitSettings'])] = roll.pick(oddValues); break;
      default: data.trackingLookups.push({ ...(roll.chance(0.7) ? { id:`look-${count}-${left}` } : {}), trackingNumber:roll.pick(oddValues) });
    }
  }
}
// One write to the renewals, costs, tasks or settings: mostly right, often with one or two fields that are not.
const days = ['2026-01-31', '2026-02-28', '2026-12-28', '2027-01-05', '2028-02-29', '2024-05-01', '2099-12-31', later(0), later(1), later(-1)];
async function storeStep(pair, roll, label) {
  const id = kind => `${kind}-random-${roll.below(6)}`;
  const day = () => roll.pick(days);
  const money = () => roll.pick([roll.below(100000) / 1000, roll.below(500), String(roll.below(9000) / 100), 0.005, 1.005]);
  const some = (most, make) => Array.from({ length:roll.below(most + 1) }, make);
  const spoil = object => {
    for (let left = roll.pick([0, 0, 0, 1, 1, 2]); left; left--) {
      const key = roll.pick(Object.keys(object));
      const value = roll.pick(oddValues.concat(days, [undefined, `sub-random-1|${days[0]}`]));
      if (value === undefined) delete object[key]; else object[key] = value;
    }
    return object;
  };
  const renewal = () => ({
    id:id('sub'), name:roll.pick(names), amount:money(), currency:roll.pick(['CNY', 'USD', 'TRY', 'EUR']), cycleUnit:roll.pick(['day', 'month', 'month']), cycleCount:roll.pick([1, 2, 3, 12, 40]), startDate:day(),
    category:roll.pick(['软件', 'AI', '域名', '工具效率', '其他']), status:roll.pick(['active', 'active', 'active', 'cancelled']), endsOn:roll.pick(['', '', day()]), stopOn:roll.pick(['', '', '', day()]), autoRenew:roll.pick([true, false]), color:roll.pick(['', '#12abEF']),
    paymentMethod:roll.pick(['', '支付宝', ...names]), provider:roll.pick(names), note:roll.pick(['', 'n']), remindDays:roll.pick([0, 3, 7]), paidThrough:roll.pick(['', day()]), terms:some(3, () => spoil({ from:day(), amount:money(), currency:'USD', cycleUnit:'month', cycleCount:1 })), prices:some(3, () => spoil({ date:day(), from:day(), amount:money(), once:roll.pick([true, false]) })), extra:roll.pick(oddValues)
  });
  const cost = () => ({ id:id('cost'), kind:roll.pick(['base', 'top', 'rent', 'other', 'salary']), per:roll.pick(['total', 'month']), name:roll.pick(names), amount:money(), startsOn:day(), endsOn:day(), paidOn:roll.pick(['', day()]), auctionOn:roll.pick(['', day()]), clicks:roll.pick([0, 5, '7']), note:'' });
  // Lines of one call that start on the same day are listed by their random ids: every line gets a day of its own.
  const oneADay = lines => lines.filter((line, at) => lines.findIndex(other => String(other.startsOn) === String(line.startsOn)) === at);
  const task = () => ({
    id:id('task'), title:roll.pick(names), note:roll.pick(['', 'a\r\nb\rc\n']), dueOn:roll.pick(['', day(), day()]), dueTime:roll.pick(['', '', '09:30']), repeat:roll.pick(['', '', 'daily', 'weekdays', 'weekly', 'monthly', 'yearly']), repeatOn:roll.pick(['', '', '2027-02-31']),
    status:roll.pick(['todo', 'doing', 'done', 'wait-0001']), position:roll.below(5), priority:roll.below(4), category:roll.pick(['', ' 采购 ', 'x']), subtasks:some(3, () => spoil({ id:id('step'), title:roll.pick(names), done:roll.pick([true, false]) }))
  });
  // `false` or 0 in these three: Node fails while writing or keeps "0.0", Rust takes it for blank (PORTING.md).
  const spoiledTask = () => { const made = spoil(task()); ['dueTime', 'repeat', 'repeatOn'].forEach(key => { if (made[key] === false || made[key] === 0) made[key] = ''; }); return made; };
  const book = () => roll.pick(['platform', 'company']);
  const [list, route, make] = roll.pick([
    ['items', '/api/subscriptions/save', () => ({ item:spoil(renewal()) })], ['items', '/api/subscriptions/save', () => ({ item:spoil(renewal()) })], ['items', '/api/subscriptions/delete', () => ({ id:id('sub') })],
    ['items', '/api/subscriptions/rate', () => spoil({ usdCnyRate:money(), rate:money() })],
    ['items', '/api/subscriptions/wallet', () => spoil({ method:roll.pick(['支付宝', ...names]), balance:roll.pick([null, money(), -5]), currency:roll.pick(['CNY', 'USD']), asOf:day(), settled:some(2, () => `${id('sub')}|${day()}`), owed:some(2, () => `${id('sub')}|${day()}`) })],
    ['items', '/api/subscriptions/options', () => spoil({ customCycles:some(3, () => spoil({ unit:roll.pick(['day', 'month']), count:roll.below(40) })), customPaymentMethods:some(3, () => roll.pick(names)), customCategories:some(3, () => roll.pick(names)) })],
    ['items', '/api/costs/save', () => ({ book:book(), item:spoil(cost()) })], ['items', '/api/costs/save', () => ({ book:book(), item:spoil(cost()) })], ['items', '/api/costs/delete', () => ({ book:book(), id:id('cost') })],
    ['items', '/api/costs/save-many', () => ({ book:book(), items:oneADay(some(3, () => spoil(cost()))) })],
    ['items', '/api/costs/month', () => spoil({ book:book(), kind:roll.pick(['ad', 'utility', 'office', 'travel', 'misc']), month:roll.pick(['2026-01', '2026-12', '2026-13']), amount:money() })],
    ['tasks', '/api/my-tasks/save', () => ({ task:spoiledTask(), ...(roll.chance(0.2) ? { restore:true } : {}) })], ['tasks', '/api/my-tasks/save', () => ({ task:spoiledTask() })], ['tasks', '/api/my-tasks/delete', () => ({ id:id('task') })],
    ['tasks', '/api/my-tasks/move', () => spoil({ id:id('task'), status:roll.pick(['todo', 'doing', 'done', 'done', 'wait-0001']), index:roll.below(5) })],
    ['tasks', '/api/my-tasks/reschedule', () => ({ items:some(3, () => spoil({ id:id('task'), dueOn:day() })) })],
    ['tasks', '/api/my-tasks/categories/rename', () => spoil({ from:roll.pick(['采购', 'x']), to:roll.pick(['', '采购', 'x']) })],
    ['tasks', '/api/my-tasks/columns/save', () => spoil({ column:spoil({ id:roll.pick(['wait-0001', 'todo', 'doing']), name:roll.pick(names) }), index:roll.below(4) })],
    ['tasks', '/api/my-tasks/columns/delete', () => spoil({ id:roll.pick(['wait-0001', 'todo', 'doing']), moveTo:roll.pick(['', 'todo', 'doing']) })],
    [null, '/api/ai-settings', () => spoil({ enabled:'是', provider:roll.pick(['custom', 'zhipu']), baseUrl:roll.pick(['https://ai.example.com/v1//', 'https://open.bigmodel.cn/api', 'http://x']), model:'m', apiKey:roll.pick(['', 'sk-made-up', 'x']) })],
    [null, '/api/tracking-settings', () => spoil({ dhlApiEnabled:'是', dhlApiKey:roll.pick(['', 'made-up-key']), fedexApiKey:'abc', fedexApiSecret:'', fedexEnv:roll.pick(['prod', 'x']), autoRunTimes:roll.pick(['9:00，18:05', '24:00', '']), lastAutoOkCount:3, lastStatus:'ok' })],
    [null, '/api/pi-settings', () => spoil({ companyName:roll.pick(names), address:'a', phone:5, validDays:roll.pick(['', '7', 30.5]), terms:'t', logo:roll.pick(['', image]) })],
    [null, '/api/feishu-settings', () => spoil({ profile:roll.pick(['', '机器人 1', '-x']), chatId:roll.pick(['', 'oc_made1up', 'x']), chatName:roll.pick(names), cliPath:roll.pick(['', '/none/lark-cli', 'x']) })]
  ]);
  const body = make();
  if (!list) { await pair.post(route, body, label(`${route} ${JSON.stringify(body).slice(0, 300)}`)); await pair.get(route, label(route)); return; }
  const wanted = (body.item || body.task || body).id;
  const version = side => side.last?.[list]?.find(entry => entry.id === wanted)?.updatedAt;
  await pair.get(route.split('/').slice(0, 3).join('/'), label(route));
  const late = roll.chance(0.1);
  await pair.post(route, side => ({ ...body, ...(late || !version(side) ? {} : { baseUpdatedAt:version(side) }) }), label(`${route} ${JSON.stringify(body).slice(0, 600)}`));
}

function randomScenario({ steps = 60, seed = 1 } = {}) {
  return {
    name:`random ${steps} steps, seed ${seed}`, about:'a seeded mix of saves, backups, restores, renewals, costs and tasks', seed:seedShop,
    async run(pair) {
      const roll = dice(seed);
      for (let count = 0; count < steps; count++) {
        const kind = roll.below(20);
        const label = text => ({ label:`step ${count + 1}, ${text}` });
        if (kind < 10) {
          // Both sides must roll the same: the change is made once, on side A's data, when both hold the same data.
          await pair.get('/api/data', { ...label('the data before a save') });
          const state = roll.below(2 ** 31);
          const wrong = roll.chance(0.05);
          const more = { ...(roll.chance(0.3) ? { saveId:`random-${roll.below(5)}-id` } : {}), ...(roll.chance(0.1) ? { customerInference:false } : {}), ...(roll.chance(0.2) ? { customerDeletes:[roll.pick(names)] } : {}), ...(roll.chance(0.2) ? { customerMoves:[{ id:'m', from:roll.pick(names), to:roll.pick(names) }] } : {}) };
          await pair.post('/api/save', side => { const { revision, ...payload } = JSON.parse(JSON.stringify(side.last)); changeState(payload.data, dice(state), count); return { state:payload, baseRevision:revision + (wrong ? 1 : 0), ...more }; }, label('save'));
        } else if (kind === 10) {
          await pair.host('bind', { account:'me', chatId:`${1000 + roll.below(6)}@lid`, customer:roll.pick(names) });
        } else if (kind === 11) {
          await pair.post('/api/backup-before-change', { reason:roll.pick(['change', 'import', 'reset']) }, { fresh:true, ...label('backup') });
        } else if (kind === 12) {
          await pair.get('/api/backups', label('backups'));
          const at = roll.below(100);
          const target = roll.chance(0.4) ? '/api/restore-backup' : '/api/backup-preview';
          await pair.post(target, side => ({ name:side.last.backups.length ? side.last.backups[at % side.last.backups.length].name : '' }), { fresh:target === '/api/restore-backup', ...label(target) });
        } else if (kind === 13) {
          await pair.restart({ signal:roll.pick(['SIGTERM', 'SIGKILL']) });
        } else {
          await storeStep(pair, roll, label);
        }
        if (count % 25 === 24) await pair.snapshot(`step ${count + 1}`);
      }
      await readAll(pair);
    }
  };
}

module.exports = { scenarios, randomScenario };
