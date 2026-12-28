#!/usr/bin/env node
// 同步到来财的模块（mac-app/laicai-sync.js），来财换成本机回环上的替身，数据库是临时文件，时钟由测试拨。
// 设了 OTS_RUST_EXAMPLES 就换成 Rust 后台里的那一份，跑同样的检查（见 helpers/rust-laicai-sync.js）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createLaicaiSync:createInNode, isDemoOrder } = require('../mac-app/laicai-sync');
const { requestJsonResponse } = require('../mac-app/outbound-http');
const { html } = require('./helpers/page-source');
const { startLaicai, waitFor } = require('./helpers/laicai-stand-in');
const { createRustLaicaiSync } = require('./helpers/rust-laicai-sync');

const createLaicaiSync = process.env.OTS_RUST_EXAMPLES ? createRustLaicaiSync : createInNode;

const minute = 60 * 1000;
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const order = (id, more = {}) => ({
  id, num:`K-${id}`, client:'Test Buyer', country:'🇺🇸 美国 United States', amount:100, paidAmount:30, currency:'USD', stage:'production', orderType:'定金订单',
  paymentChannel:'Paypal', productType:'睫毛', owner:'Kris', createdAt:iso(Date.now()), orderMonth:iso(Date.now()).slice(0, 7), note:'', shipments:[], attachments:[], ...more
});

async function setup(run, { on = true, start = [] } = {}) {
  const laicai = await startLaicai();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-laicai-'));
  let db, databaseFile;
  const opened = [];
  const open = () => {
    databaseFile = path.join(dir, `orders-${opened.length}.sqlite`);
    db = new DatabaseSync(databaseFile);
    opened.push(db);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA busy_timeout = 5000; CREATE TABLE orders(id TEXT PRIMARY KEY, bucket TEXT, position INTEGER, data_json TEXT); CREATE TABLE customers(name TEXT PRIMARY KEY, data_json TEXT);');
  };
  open();
  const world = { laicai, dir, clock:Date.now(), buckets:{ orders:[...start], trashOrders:[], deletedOrders:[] }, customers:{} };
  world.write = () => {
    db.exec('BEGIN IMMEDIATE; DELETE FROM orders; DELETE FROM customers;');
    Object.entries(world.buckets).forEach(([bucket, items]) => items.forEach((item, i) => db.prepare('INSERT INTO orders VALUES(?, ?, ?, ?)').run(item.id, bucket, i, JSON.stringify(item))));
    Object.entries(world.customers).forEach(([name, profile]) => db.prepare('INSERT INTO customers VALUES(?, ?)').run(name, JSON.stringify(profile)));
    db.exec('COMMIT');
  };
  world.write();
  const make = () => createLaicaiSync({
    currentDatabase:() => db, now:() => world.clock, delayMs:5,
    send:(name, options) => requestJsonResponse(laicai.url + name, { ...options, headers:{ ...options.headers, Authorization:`Bearer ${'L'.repeat(43)}` } }),
    imagePath:url => { const file = path.resolve(dir, url.replace('/attachments/', '')); if (!file.startsWith(dir + path.sep)) throw new Error('outside'); return file; },
    rust:{ databaseFile:() => databaseFile, folder:dir, url:laicai.url }
  });
  world.sync = make();
  world.restart = () => { world.sync.close?.(); world.sync = make(); world.sync.resume(); };
  // 保存一次：change 改数据，之后和 server.js 一样叫 afterSave。
  world.save = (change = () => {}, options) => { change(world.buckets); world.write(); world.sync.afterSave(options); };
  world.quiet = async () => { await new Promise(resolve => setTimeout(resolve, 60)); await world.sync.idle(); };
  world.settled = async () => { await waitFor(() => !world.sync.status().moving, 'everything sent'); await world.quiet(); };
  world.state = id => world.sync.status(id).order;
  world.swapDatabase = () => { open(); world.write(); };
  try {
    if (on) world.sync.setOn(true);
    await run(world);
  } finally {
    world.sync.close?.();
    laicai.close();
    opened.forEach(database => database.close());
    fs.rmSync(dir, { recursive:true, force:true });
  }
}

(async () => {
  // 默认关着：什么都不发，保存照常。
  await setup(async w => {
    w.save(b => b.orders.push(order('n1')));
    await w.quiet();
    assert.equal(w.sync.status().mode, 'off');
    assert.equal(w.laicai.calls.length, 0, '关着的时候一个请求都不发');
  }, { on:false });

  // 第一次打开：已有的正式订单（垃圾箱、已删除、旧写法的阶段也算）都不传；那时的报价和草稿转正以后传；新单保存后传；示例不传。
  await setup(async w => {
    w.buckets.trashOrders.push(order('old2'));
    w.buckets.deletedOrders.push(order('old3', { stage:'done' }));
    w.write();
    w.sync.setOn(true);
    await w.quiet();
    assert.equal(w.laicai.calls.length, 0, '打开开关本身不传任何老单');
    w.save(b => { b.orders.find(o => o.id === 'old1').note = '老单改了备注'; b.orders.find(o => o.id === 'old4').stage = 'balance'; b.orders.push(b.trashOrders.pop()); b.orders.push(order('o3'), order('demo-o1')); });
    await w.quiet();
    assert.equal(w.laicai.calls.length, 0, '老单改了、恢复了，以及示例订单，都不传');
    w.save(b => { b.orders.find(o => o.id === 'quote').stage = 'production'; b.orders.find(o => o.id === 'draft').isDraft = false; b.orders.push(order('new1')); });
    await w.settled();
    assert.deepEqual(w.laicai.sent().map(o => o.id).sort(), ['draft', 'new1', 'quote']);
    assert.equal(w.sync.status().sent, 3);
    const headers = w.laicai.calls[0].headers;
    assert.equal(headers['content-type'], 'application/json');

    // 没变的不再传；客户档案改了也不用重传；改了的只传那一张。
    w.customers['Test Buyer'] = { id:'c1', phones:['+1 555 0100'] };
    w.save();
    await w.quiet();
    assert.equal(w.laicai.sent().length, 3, '没变的单不重传');
    w.save(b => { b.orders.find(o => o.id === 'new1').amount = 250; });
    await w.settled();
    assert.deepEqual(w.laicai.sent().slice(3).map(o => [o.id, o.amount]), [['new1', 250]]);

    // 退回报价：不传；再转正、内容变了才传。
    w.save(b => { Object.assign(b.orders.find(o => o.id === 'new1'), { stage:'quote', amount:300 }); });
    await w.quiet();
    assert.equal(w.laicai.sent().length, 4, '退回报价的单不传');
    w.save(b => { b.orders.find(o => o.id === 'new1').stage = 'shipment'; });
    await w.settled();
    assert.deepEqual(w.laicai.sent().slice(4).map(o => [o.stage, o.amount]), [['shipment', 300]]);

    // OTS 里删了：来财不动，列出来；恢复回来又是已同步。
    w.save(b => { b.trashOrders.push(b.orders.pop()); });
    await w.quiet();
    assert.deepEqual(w.sync.status().deleted.map(o => o.id), ['new1']);
    assert.equal(w.laicai.sent().length, 5);
    w.save(b => { b.orders.push(b.trashOrders.pop()); });
    await w.settled();
    assert.equal(w.sync.status().deleted.length, 0);
    assert.equal(w.laicai.sent().length, 5, '恢复回来内容没变，不重传');
  }, { on:false, start:[order('old1'), order('old4', { stage:'尾款' }), order('quote', { stage:'quote' }), order('draft', { isDraft:true })] });

  // 字段：照合约的写法。
  await setup(async w => {
    w.customers['Test Buyer'] = { id:'cust-1', country:'🇫🇷 法国 France', contacts:['Ann'], phones:['+1 555 0100', '+1 555 0101'], emails:['ann@example.com'], addresses:['1 Test Road'], alibabaId:'ali-1', paymentMethod:'PayPal', productType:'睫毛' };
    w.save(b => b.orders.push(order('f1', {
      client:'test buyer', orderDetail:'0.07 C 12mm', items:[{ name:'睫毛', spec:'0.07 C', qty:10, unit:'盒', unitPrice:8.5 }, { name:'运费', spec:'', qty:null, unit:'', unitPrice:30 }, { name:'', spec:'', qty:null, unit:'', unitPrice:-5 }], note:'急', urgentOrder:true, latestShipDate:'2026-12-30', customerRequiredDate:'2027-01-05',
      shipments:[{ trackingNumber:'1Z9', carrier:'UPS', shippedAt:'2026-12-20', status:'运输中' }, { trackingNumber:'' }]
    })));
    await w.settled();
    const [sent] = w.laicai.sent();
    assert.deepEqual(sent, {
      id:'f1', num:'K-f1', created_at:iso(Date.now()), order_month:iso(Date.now()).slice(0, 7), currency:'USD', amount:100, paid_amount:30, stage:'production', order_type:'定金订单',
      payment_channel:'Paypal', product_type:'睫毛', owner:'Kris', shipments:[{ number:'1Z9', carrier:'UPS', shipped_at:'2026-12-20' }], detail:'0.07 C 12mm\n睫毛 0.07 C × 10 盒\n运费', note:'急', urgent:true,
      latest_ship_date:'2026-12-30', customer_required_date:'2027-01-05',
      customer:{ id:'cust-1', name:'test buyer', country:'🇫🇷 法国 France', contact:'Ann', phones:['+1 555 0100', '+1 555 0101'], emails:['ann@example.com'], address:'1 Test Road', alibaba_id:'ali-1', payment_channel:'PayPal', product_type:'睫毛' }
    });
  });

  // 回话丢了：再发的是同一份内容、同一个 id。没网时间隔越来越长；重新打开 OTS 就再试。
  await setup(async w => {
    w.laicai.reply = () => 'drop';
    w.save(b => b.orders.push(order('r1')));
    await waitFor(() => w.laicai.calls.length === 1 && w.sync.status().problem === 'offline', 'first try lost');
    const again = async (ms, expected, label) => {
      w.clock += ms;
      w.save();
      await w.quiet();
      assert.equal(w.laicai.calls.length, expected, label);
    };
    await again(0.5 * minute, 1, '一分钟内不再试');
    await again(0.6 * minute, 2, '一分钟后再试');
    await again(1.5 * minute, 2, '第二次要等两分钟');
    await again(0.6 * minute, 3, '两分钟后再试');
    await again(4.5 * minute, 3, '第三次要等五分钟');
    w.laicai.reply = () => null;
    w.restart();
    await w.settled();
    const bodies = w.laicai.sent().map(item => JSON.stringify(item));
    assert.equal(bodies.length, 4);
    assert.equal(new Set(bodies).size, 1, '每次发的都一样');
    assert.equal(w.laicai.orders.size, 1);
    assert.equal(w.sync.status().problem, '');
  });

  // 没网时点「重试」不用等。
  await setup(async w => {
    w.laicai.reply = () => ({ status:503 });
    w.save(b => b.orders.push(order('x1')));
    await waitFor(() => w.sync.status().problem === 'offline', 'offline');
    w.laicai.reply = () => null;
    w.sync.retry();
    await w.settled();
    assert.equal(w.state('x1').state, 'sent');
  });

  // 来财那边还没有这个接口（404）：当成连不上，过后再传，不算来财不收。
  await setup(async w => {
    w.laicai.reply = () => ({ status:404 });
    w.save(b => b.orders.push(order('early')));
    await waitFor(() => w.sync.status().problem === 'offline', 'not there yet');
    assert.equal(w.state('early').state, 'pending');
    w.laicai.reply = () => null;
    w.clock += 1.1 * minute;
    w.save();
    await w.settled();
    assert.equal(w.state('early').state, 'sent');
  });

  // 备注很长的单：一次发的总量在来财的 256 KB 以内，分几次发完。编号来财不认的单不发，也不挡别的。
  await setup(async w => {
    w.save(b => { for (let i = 0; i < 6; i++) b.orders.push(order(`big${i}`, { note:'长'.repeat(25 * 1024) })); b.orders.push(order('bad id')); });
    await waitFor(() => w.laicai.orders.size === 6, 'all the long ones');
    await w.quiet();
    assert.ok(w.laicai.calls.length > 1 && w.laicai.calls.every(call => Number(call.headers['content-length']) <= 256 * 1024), '每次都不超过 256 KB');
    assert.ok(w.laicai.sent().every(item => item.id !== 'bad id'));
    assert.deepEqual([w.state('bad id').state, /复制成一张新单/.test(w.state('bad id').message)], ['refused', true]);
  });

  // 太频繁：等来财说的那么久。
  await setup(async w => {
    w.laicai.reply = () => ({ status:429, data:{ ok:false, error:'rate_limited', retry_after_s:300 } });
    w.save(b => b.orders.push(order('l1')));
    await waitFor(() => w.laicai.calls.length === 1, 'limited');
    await w.sync.idle();
    w.laicai.reply = () => null;
    w.clock += 4 * minute;
    w.save();
    w.sync.retry();
    await w.quiet();
    assert.equal(w.laicai.calls.length, 1, '没到时间，点重试也不发');
    w.clock += 1.1 * minute;
    w.save();
    await w.settled();
    assert.equal(w.state('l1').state, 'sent');
  });

  // 登录失效 / 没有权限：停下，之后的保存也不再发；重新登录接着传。版本太旧也停。
  for (const status of [401, 403, 426]) {
    await setup(async w => {
      w.laicai.reply = () => ({ status, data:{ ok:false } });
      w.save(b => b.orders.push(order('a1')));
      await waitFor(() => w.sync.status().problem === (status === 426 ? 'old_version' : 'login'), `stops at ${status}`);
      w.save(b => b.orders.push(order('a2')));
      w.clock += 120 * minute;
      await w.quiet();
      assert.equal(w.laicai.calls.length, 1);
      assert.equal(w.sync.status().waiting, 2);
      w.laicai.reply = () => null;
      w.sync.resume();
      await w.settled();
      assert.equal(w.sync.status().sent, 2);
    });
  }

  // 账号不是来财的系统管理员：不叫人重新登录（没有用）；在来财改好后点「马上再试」接着传。
  await setup(async w => {
    w.laicai.reply = () => ({ status:403, data:{ ok:false, error:'forbidden' } });
    w.save(b => b.orders.push(order('a1')));
    await waitFor(() => w.sync.status().problem === 'not_admin', 'says the account may not');
    await assert.rejects(() => w.sync.trial(), /不是系统管理员/);
    w.laicai.reply = () => null;
    w.sync.retry();
    await w.settled();
    assert.equal(w.sync.status().sent, 1);
  });

  // 半路上别人回的（没有 ok 的拦截页、转发出错）不算来财拒绝：过一会儿自己再传，也不叫人重新登录。
  for (const status of [200, 302, 400, 403]) {
    await setup(async w => {
      w.laicai.reply = () => ({ status, data:{} });
      w.save(b => b.orders.push(order('a1')));
      await waitFor(() => w.sync.status().problem === 'offline', `a stray ${status} waits`);
      assert.equal(w.state('a1').state, 'pending');
      w.laicai.reply = () => null;
      w.clock += 2 * minute;
      w.save();
      await w.settled();
      assert.equal(w.state('a1').state, 'sent');
    });
  }

  // 答过还没传成，单子又改了：旧的回答不算，重新问。没改就带着回答再传。
  await setup(async w => {
    w.laicai.rule = item => item.pick || item.keep_lai ? null : { status:'customer_choice', candidates:[{ id:'9', name:'A', country:'US', where:'live' }] };
    w.save(b => b.orders.push(order('e1'), order('e2')));
    await w.settled();
    w.laicai.reply = () => ({ status:503 });
    w.sync.answer({ id:'e1', choice:'customer', customerId:'9' });
    w.sync.answer({ id:'e2', choice:'customer', customerId:'9' });
    await waitFor(() => w.sync.status().problem === 'offline', 'the answers did not arrive');
    w.save(b => { b.orders[0].client = 'Someone Else'; });
    await w.quiet();
    w.laicai.reply = () => null;
    w.clock += 5 * minute;
    w.save();
    await w.settled();
    assert.equal(w.state('e1').ask, 'customer_choice', '改过的重新问');
    assert.equal(w.laicai.orders.has('e1'), false);
    assert.equal(w.state('e2').state, 'sent');
  });

  // 来财里已经有同号的单：可以说「是同一张」，以后不传；已经连着的单改号撞了别人的，不给这个选择。
  await setup(async w => {
    w.save(b => b.orders.push(order('s1')));
    await w.settled();
    w.laicai.rule = () => ({ status:'refused', error:'num_taken', message:'订单号已经有了' });
    w.save(b => { b.orders[0].num = 'K-9'; b.orders.push(order('s2')); });
    await w.settled();
    assert.deepEqual([w.state('s1').sameNumber, w.state('s2').sameNumber], [undefined, true]);
    assert.throws(() => w.sync.answer({ id:'s1', choice:'same' }), /情况变了/);
    w.sync.answer({ id:'s2', choice:'same' });
    assert.deepEqual([w.state('s2').state, w.state('s2').status], ['old', 'same_order']);
  });

  // 一张图片老传不上去：别的图片和新订单照传；它自己过一会儿再来。退回报价又拿掉图片的单不再占着位置。
  await setup(async w => {
    for (const name of ['bad', 'good', 'gone']) fs.writeFileSync(path.join(w.dir, `${name}.png`), name);
    const withPicture = (id, name) => order(id, { attachments:[{ name, fileUrl:`/attachments/${name}.png` }] });
    w.laicai.reply = call => call.kind === 'files' && call.name !== 'good' ? { status:503 } : null;
    w.save(b => b.orders.push(withPicture('p1', 'good'), withPicture('p2', 'bad'), withPicture('p3', 'gone')));
    await waitFor(() => w.laicai.pictures.length === 1, 'the good picture goes through');
    w.save(b => b.orders.push(order('p4')));
    await waitFor(() => w.state('p4')?.state === 'sent', 'a new order does not wait');
    assert.equal(w.sync.status().problem, '');
    w.save(b => { Object.assign(b.orders[2], { stage:'quote', attachments:[] }); });
    await w.quiet();
    w.laicai.reply = () => null;
    w.clock += 60 * minute;
    w.save();
    await w.settled();
    assert.equal(w.laicai.pictures.length, 2);
    assert.equal(w.sync.status().waiting, 0);
  });

  // 要人选的：先选客户，再问是不是同一张单；两次的回答一起带上。
  await setup(async w => {
    const candidates = [{ id:'9', name:'Test Buyer', country:'US', where:'live' }, { id:'10', name:'Test Buyer', country:'FR', where:'pool' }];
    w.laicai.rule = item => !item.pick ? { status:'customer_choice', candidates }
      : !item.create_anyway ? { status:'possible_duplicate', candidates:[{ num:'KL1', created_at:'2026-12-01', amount:100, currency:'USD', owner:'Kris' }] } : null;
    w.save(b => b.orders.push(order('q1'), order('q2')));
    await w.settled();
    assert.deepEqual(w.sync.status().asks.map(o => o.ask), ['customer_choice', 'customer_choice']);
    assert.deepEqual(w.sync.status().asks.map(o => o.id), ['q1', 'q2']);
    w.clock += 1000;
    w.sync.answer({ id:'q2', choice:'customer', customerId:'9' });
    await w.settled();
    assert.deepEqual(w.sync.status().asks.map(o => o.id), ['q2', 'q1'], '刚变的在最前面');
    assert.equal(w.laicai.orders.size, 0);
    assert.throws(() => w.sync.answer({ id:'q1', choice:'create' }), /情况变了/, '问的是客户，不能答别的');
    assert.throws(() => w.sync.answer({ id:'q1', choice:'customer', customerId:'10' }), /情况变了/, '公海里的客户先要在来财领回来');
    w.sync.answer({ id:'q1', choice:'customer', customerId:'9' });
    await w.settled();
    assert.equal(w.state('q1').ask, 'possible_duplicate');
    w.sync.answer({ id:'q1', choice:'create' });
    await w.settled();
    assert.deepEqual([w.laicai.sent().at(-1).pick, w.laicai.sent().at(-1).create_anyway], [{ customer_id:'9' }, true]);
    assert.equal(w.state('q1').state, 'sent');
    // 就是同一张单：以后都不传。
    w.sync.answer({ id:'q2', choice:'same' });
    const before = w.laicai.sent().length;
    w.save(b => { b.orders.find(o => o.id === 'q2').note = '再改'; });
    await w.quiet();
    assert.equal(w.laicai.sent().length, before);
    assert.equal(w.state('q2').status, 'same_order');
    assert.deepEqual([...w.laicai.orders.keys()], ['q1']);
  });

  // 两边都改过：用 OTS 的 / 以来财为准；来财锁住的几项只能以来财为准。
  await setup(async w => {
    const conflicts = [{ field:'amount', ots:100, lai:120 }, { field:'note', ots:'', lai:'x' }];
    w.laicai.rule = item => !item.use_ots && !item.keep_lai ? { status:'conflict', conflicts } : null;
    w.save(b => b.orders.push(order('c1'), order('c2')));
    await w.settled();
    w.sync.answer({ id:'c1', choice:'ots' });
    await w.settled();
    assert.deepEqual(w.laicai.sent().at(-1).use_ots, ['amount', 'note']);
    assert.deepEqual(w.laicai.sent().at(-1).lai_seen, { amount:120, note:'x' }, '来财后来又改了，那边才知道要再问');
    w.sync.answer({ id:'c2', choice:'laicai' });
    await w.settled();
    assert.deepEqual(w.laicai.sent().at(-1).keep_lai, ['amount', 'note']);
    w.save(b => { b.orders.find(o => o.id === 'c1').amount = 130; });
    await w.settled();
    assert.deepEqual([w.laicai.sent().at(-1).use_ots, w.laicai.sent().at(-1).lai_seen], [undefined, undefined], '回答只用一次');
    assert.equal(w.state('c1').ask, 'conflict');
    conflicts[0].locked = true;
    w.save(b => b.orders.push(order('c3')));
    await w.settled();
    w.sync.answer({ id:'c3', choice:'ots' });
    await w.settled();
    assert.deepEqual([w.laicai.sent().at(-1).use_ots, w.laicai.sent().at(-1).keep_lai], [['note'], ['amount']]);
    conflicts.pop();
    w.save(b => b.orders.push(order('c4')));
    await w.settled();
    assert.throws(() => w.sync.answer({ id:'c4', choice:'ots' }), /情况变了/);
    w.sync.answer({ id:'c4', choice:'laicai' });
    await w.settled();
    assert.equal(w.state('c4').state, 'sent');
  });

  // 来财没收：不自动重发，改了或点重试才再传；一张没收不挡别的。来财里删了：不再传。忙：过一会儿再传。
  await setup(async w => {
    let says = { bad:{ status:'refused', error:'num_taken', message:'订单号已经有了' }, gone:{ status:'removed' }, busy:{ status:'retry' } };
    w.laicai.rule = item => says[item.id] || null;
    w.save(b => b.orders.push(order('bad'), order('gone'), order('busy'), order('good')));
    await waitFor(() => w.state('good')?.state === 'sent', 'the good one');
    await w.quiet();
    assert.deepEqual([w.state('bad').state, w.state('bad').message, w.state('gone').status, w.state('busy').state], ['refused', '订单号已经有了', 'removed', 'pending']);
    assert.equal(w.sync.status().deleted.length, 0, '来财里删的不算「OTS 里已删」');
    const before = w.laicai.sent().length;
    w.save();
    await w.quiet();
    assert.equal(w.laicai.sent().length, before);
    says = {};
    w.sync.retry({ id:'bad' });
    w.clock += 1.1 * minute;
    w.save();
    await w.settled();
    assert.deepEqual(w.laicai.sent().slice(before).map(o => o.id).sort(), ['bad', 'busy']);
    assert.equal(w.sync.status().waiting, 0);
  });

  // 图片：各传一次；来财已有的不传；读不到的、来财不收的记下原因；加一张只传那一张；链接附件、指到外面的地址不传。
  await setup(async w => {
    const picture = (name, content) => { fs.writeFileSync(path.join(w.dir, name), content); return { name:`图 ${name}`, fileUrl:`/attachments/${name}` }; };
    const one = picture('1.webp', 'one');
    w.save(b => b.orders.push(order('p1', { attachments:[one, picture('2.webp', 'two'), picture('3.webp', 'one'), picture('4.avif', 'avif...'), { name:'缺', fileUrl:'/attachments/missing.png' }, { name:'外', fileUrl:'/attachments/../../etc/passwd' }, { name:'PI', link:'https://example.com/pi' }] })));
    await w.settled();
    assert.deepEqual(w.laicai.pictures.map(item => item.name), ['图 1.webp', '图 2.webp'], '同样内容的只传一次');
    assert.deepEqual(w.sync.status().pictures.map(o => o.pictureProblems), [['来财不收这种图片', '图片文件不在这台 Mac 上', '图片文件不在这台 Mac 上']]);
    const orders = w.laicai.sent().length;
    w.save(b => b.orders[0].attachments.push(picture('5.webp', 'five')));
    await w.settled();
    w.save();
    await w.quiet();
    assert.equal(w.laicai.pictures.length, 3);
    assert.equal(w.laicai.sent().length, orders, '只加图片不用重传订单');
    // 超过 20 MB 的不发。传图片时才知道这张单在来财被删了：不再传，也不再问。
    fs.writeFileSync(path.join(w.dir, 'huge.webp'), Buffer.alloc(20 * 1024 * 1024 + 1));
    w.save(b => b.orders.push(order('p3', { attachments:[{ name:'大', fileUrl:'/attachments/huge.webp' }] })));
    await w.settled();
    assert.deepEqual(w.state('p3').pictureProblems, ['图片太大，来财最多收 20 MB']);
    w.laicai.reply = call => call.kind === 'files' ? { status:410, data:{ ok:false } } : null;
    w.save(b => b.orders.push(order('p4', { attachments:[picture('6.webp', 'six')] })));
    await waitFor(() => w.state('p4')?.status === 'removed', 'removed in 来财');
    const asked = w.laicai.calls.length;
    w.laicai.reply = () => null;
    w.save();
    await w.quiet();
    assert.equal(w.laicai.calls.length, asked);
    // 换过记录（例如换电脑）：来财说已经有的不再传。
    w.swapDatabase();
    w.sync.setOn(true);
    w.save(b => b.orders.push(order('p2', { attachments:[one] })));
    const { sha } = w.laicai.pictures[0];
    w.laicai.orders.set('p2', { files:new Set([sha]) });
    await w.settled();
    assert.equal(w.laicai.pictures.length, 3);
    assert.equal(w.state('p2').state, 'sent');
  });

  // 导入、恢复示例：停下，再打开才传；换进来的老单不算新单，之前没传完的还接着传。
  await setup(async w => {
    w.laicai.reply = () => ({ status:503 });
    w.save(b => b.orders.push(order('wait1')));
    await waitFor(() => w.sync.status().problem === 'offline', 'offline');
    w.laicai.reply = () => null;
    w.save(b => b.orders.push(order('imported')), { replaced:true });
    assert.equal(w.sync.status().mode, 'paused');
    w.clock += 60 * minute;
    w.save(b => b.orders.push(order('made-while-paused')));
    await w.quiet();
    assert.equal(w.laicai.orders.size, 0, '停下以后不传');
    w.sync.setOn(true);
    await w.settled();
    assert.deepEqual([...w.laicai.orders.keys()].sort(), ['made-while-paused', 'wait1']);

    // 恢复备份：来财里有什么照恢复前的记；备份里的老单不传；停下。
    const kept = w.sync.beforeRestore();
    w.buckets.orders = [order('from-backup'), order('wait1')];
    w.swapDatabase();
    w.sync.afterRestore(kept);
    assert.equal(w.sync.status().mode, 'paused');
    const before = w.laicai.sent().length;
    w.sync.setOn(true);
    await w.settled();
    assert.equal(w.laicai.sent().length, before, '没有要重传的');
    assert.deepEqual(w.sync.status().deleted.map(o => o.id), ['made-while-paused']);
  });

  // 试跑：开关关着也能跑，只发 dry_run，只比最近 60 天的正式订单，20 张一批；什么都不记。
  await setup(async w => {
    w.laicai.rule = item => item.id === 't1' ? { status:'possible_duplicate', candidates:[{ num:'KL1' }] } : null;
    w.save(b => { for (let i = 0; i < 25; i++) b.orders.push(order(`t${i}`)); b.orders.push(order('far', { createdAt:iso(Date.now() - 90 * 24 * 60 * minute) }), order('q', { stage:'quote' }), order('o1')); });
    const result = await w.sync.trial();
    assert.equal(result.total, 25);
    assert.equal(result.items.filter(item => item.status === 'created').length, 24);
    assert.deepEqual(result.items.find(item => item.id === 't1').candidates, [{ num:'KL1' }]);
    assert.deepEqual(w.laicai.calls.map(call => [call.body.dry_run, call.body.orders.length]), [[true, 20], [true, 5]]);
    assert.equal(w.laicai.orders.size, 0);
    assert.equal(w.sync.status().mode, 'off');
    w.laicai.reply = () => ({ status:401 });
    await assert.rejects(() => w.sync.trial(), /请重新登录/);
  }, { on:false });

  // 页面里的示例订单，这里都认得。
  const demo = [...html.slice(html.indexOf('const demoOrders = ['), html.indexOf('const demoCustomerProfiles')).matchAll(/\{ id:'([^']+)'/g)].map(match => match[1]);
  assert.ok(demo.length >= 14 && demo.every(id => isDemoOrder({ id })), '示例订单的编号变了，laicai-sync.js 也要认得');
  assert.equal(isDemoOrder({ id:`o${Date.now()}` }), false);

  console.log('Laicai sync passed: off by default, old orders stay, new ones once, lost answers, pauses, limits, answers, pictures, import/restore, trial.');
})().catch(error => { console.error(error); process.exit(1); });
