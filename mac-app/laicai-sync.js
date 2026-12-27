'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const { fail, localDate, transaction } = require('./store-fields');

// 同步到来财：正式订单和它的图片单向传给来财（公司的云端客户管理系统，见 company-login.js）。
// 默认关着。第一次打开时已有的正式订单记成 old，永远不传；之后新出现的正式订单才传（那时的报价、草稿转正以后也算新的）。
// 恢复备份、导入、恢复示例之后停下（paused），等人再打开；示例订单从来不传。这里只读订单，不改订单，也不删来财的东西。
// 状态只在 laicai_sync_orders / laicai_sync_meta 两张表里，不进 /api/save 的数据；SQLite 备份带着它们。
//
// 一张单的 state：
//   old           打开同步之前就有的，或者人说了「来财里就是同一张单」：不传
//   pending       有东西没传
//   sent          传好了（图片可能还在传，看 todo）
//   needs-answer  来财要人选一下，result 里写着选什么
//   refused       来财没收，result.message 是原因；订单改了或点「重试」再传
//   left          不用再传：OTS 里删了（result.status 是 ots_deleted），或者来财里删了（removed）；还没传过又退回报价的也停在这里
// in_laicai：'' 来财没有这张单；maybe 发出去了没等到回话；yes 有。hash：上一次得到回话的那份内容。
// 发出去没等到回话的，下次原样再发：来财按订单 id 认，不会变成两张。
const formalStages = ['production', 'balance', 'shipment', 'done'];
const settledStatuses = ['created', 'updated', 'same'];
const questions = ['customer_choice', 'possible_duplicate', 'conflict'];
const orderIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const maxBatch = 20;
const maxBatchBytes = 200 * 1024;
const maxImageBytes = 20 * 1024 * 1024;
const trialDays = 60;
const minutes = count => count * 60 * 1000;
const loginText = '请重新登录';
const notAdminText = '来财里这个账号不是系统管理员，传不了';

const text = value => String(value ?? '').trim();
const isDraft = order => order.isDraft === true || order.isDraft === 'true';
// 页面里的示例订单是 o1…o14，随软件带的示例数据是 demo-…；自己建的单是 o 加 13 位时间。
const isDemoOrder = order => /^(?:o\d{1,2}|demo-.*)$/.test(text(order.id));
const isFormal = order => !isDraft(order) && formalStages.includes(order.stage) && !isDemoOrder(order);
// 第一次打开时宁可多记：只有明确是报价或草稿的不记成 old，免得旧写法的阶段过后被页面改正，老单当成新单传出去。
const isQuote = order => isDraft(order) || ['', 'quote', 'sample'].includes(text(order.stage));
const day = value => (/^\d{4}-\d{2}-\d{2}/.exec(text(value)) || [''])[0];
const money = value => { const number = Number(value); return Number.isFinite(number) ? number : 0; };
const list = (many, one) => (Array.isArray(many) && many.length ? many : [one]).map(text).filter(Boolean);

// 来财没有一样货一行的明细：订单详情那几行字后面接着写品名、规格、数量。单价不写，来财里有的同事看不到金额。
function orderDetail(order) {
  const items = (Array.isArray(order.items) ? order.items : []).map(item => [text(item?.name), text(item?.spec), text(item?.qty) && `× ${[text(item.qty), text(item.unit)].filter(Boolean).join(' ')}`].filter(Boolean).join(' '));
  return [text(order.orderDetail), ...items].filter(Boolean).join('\n');
}
function customerPayload(order, profile = {}) {
  return {
    id:text(profile.id || order.customerId), name:text(order.client), country:text(profile.country || order.country),
    contact:list(profile.contacts, profile.contact)[0] || '', phones:list(profile.phones, profile.phone), emails:list(profile.emails, profile.email),
    address:list(profile.addresses, profile.address)[0] || '', alibaba_id:text(profile.alibabaId),
    payment_channel:text(profile.paymentMethod), product_type:text(profile.productType)
  };
}
function orderPayload(order, profile) {
  const createdAt = day(order.createdAt) || day(order.updated);
  return {
    id:text(order.id), num:text(order.num), created_at:createdAt, order_month:(/^\d{4}-\d{2}/.exec(text(order.orderMonth)) || [createdAt.slice(0, 7)])[0],
    currency:text(order.currency) || 'USD', amount:money(order.amount), paid_amount:money(order.paidAmount), stage:order.stage,
    order_type:text(order.orderType) || '定金订单', payment_channel:text(order.paymentChannel), product_type:text(order.productType), owner:text(order.owner),
    shipments:(Array.isArray(order.shipments) ? order.shipments : []).map(item => ({ number:text(item?.trackingNumber), carrier:text(item?.carrier), shipped_at:day(item?.shippedAt) })).filter(item => item.number),
    detail:orderDetail(order), note:text(order.note), urgent:order.urgentOrder === true,
    latest_ship_date:day(order.latestShipDate), customer_required_date:day(order.customerRequiredDate),
    customer:customerPayload(order, profile)
  };
}
// 来财只在第一次认客户，之后客户档案怎么改都不影响这张单：传过的单不把客户算进去，改一个电话不用把他的单全部重传。
function fingerprint(payload, inLaicai) {
  return crypto.createHash('sha256').update(JSON.stringify(inLaicai === 'yes' ? { ...payload, customer:undefined } : payload)).digest('hex');
}
// 存在本机的图片；只贴了链接的附件不传。
function pictureUrls(order) {
  return [...new Set((Array.isArray(order.attachments) ? order.attachments : []).map(item => text(item?.fileUrl)).filter(url => url.startsWith('/attachments/')))];
}
function pictureName(order, url) {
  const item = order.attachments.find(attachment => text(attachment?.fileUrl) === url);
  return text(item?.name).slice(0, 100) || 'image';
}
const parse = (json, fallback) => { try { return JSON.parse(json) ?? fallback; } catch (_) { return fallback; } };

function openStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS laicai_sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS laicai_sync_orders (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      num TEXT NOT NULL DEFAULT '',
      client TEXT NOT NULL DEFAULT '',
      in_laicai TEXT NOT NULL DEFAULT '',
      hash TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL DEFAULT '{}',
      answer TEXT NOT NULL DEFAULT '{}',
      files TEXT NOT NULL DEFAULT '{}',
      todo INTEGER NOT NULL DEFAULT 0,
      tries INTEGER NOT NULL DEFAULT 0,
      next_try INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  const fromRow = row => row && { ...row, result:parse(row.result, {}), answer:parse(row.answer, {}), files:parse(row.files, {}) };
  const orderFrom = row => ({ ...parse(row.data_json, {}), id:row.id });
  return {
    db,
    mode:() => db.prepare("SELECT value FROM laicai_sync_meta WHERE key = 'mode'").get()?.value || '',
    setMode:value => { db.prepare("INSERT OR REPLACE INTO laicai_sync_meta(key, value) VALUES('mode', ?)").run(value); },
    rows:() => db.prepare('SELECT * FROM laicai_sync_orders ORDER BY updated_at DESC, id').all().map(fromRow),
    row:id => fromRow(db.prepare('SELECT * FROM laicai_sync_orders WHERE id = ?').get(String(id ?? ''))),
    put:row => {
      db.prepare(`INSERT OR REPLACE INTO laicai_sync_orders(id, state, num, client, in_laicai, hash, result, answer, files, todo, tries, next_try, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.state, row.num || '', row.client || '', row.in_laicai || '', row.hash || '',
        JSON.stringify(row.result || {}), JSON.stringify(row.answer || {}), JSON.stringify(row.files || {}), row.todo || 0, row.tries || 0, row.next_try || 0, row.updated_at || 0);
    },
    orders:() => db.prepare('SELECT id, bucket, data_json FROM orders ORDER BY bucket, position').all().map(row => ({ bucket:row.bucket, order:orderFrom(row) })),
    order:id => { const row = db.prepare("SELECT id, data_json FROM orders WHERE id = ? AND bucket = 'orders'").get(id); return row && orderFrom(row); },
    // 订单上的名字和档案只差大小写也算同一位（页面也这样认）。
    profile:name => parse((db.prepare('SELECT data_json FROM customers WHERE name = ?').get(text(name))
      || db.prepare('SELECT data_json FROM customers WHERE name = ? COLLATE NOCASE').get(text(name)))?.data_json, {})
  };
}

// currentDatabase：现在开着的库，没有就是 null；send(路径, 选项) → { status, data }：带着登录发给来财（companyLogin.authorized）；
// imagePath：附件地址 → 附件文件夹里的文件，指到外面就抛错。后面几个是等待时间，测试改短。
function createLaicaiSync({ currentDatabase, send, imagePath, now = Date.now, delayMs = 10 * 1000, retryMs = [1, 2, 5, 10, 30, 60].map(minutes), tickMs = minutes(5) }) {
  let opened = null;
  let running = null;
  let timer = null;
  let dirty = true;
  let stopped = '';
  let offlineTries = 0;
  let offlineUntil = 0;
  let limitedUntil = 0;

  function store() {
    const db = currentDatabase();
    if (!db) return null;
    if (opened?.db !== db) opened = openStore(db);
    return opened;
  }
  const needStore = () => store() || fail('数据库暂不可用', 503);
  const wait = tries => retryMs[Math.min(tries, retryMs.length) - 1];
  // 同步出什么错都不能影响保存、恢复：记一笔就算。
  const quietly = work => { try { return work(); } catch (error) { console.error(`来财同步：${error.message || error}`); return null; } };
  const fresh = order => ({ id:order.id, num:text(order.num), client:text(order.client), updated_at:now() });

  function markOld(s, all = s.orders()) {
    all.forEach(({ order }) => { if (!isQuote(order) && !isDemoOrder(order) && !s.row(order.id)) s.put({ ...fresh(order), state:'old' }); });
  }

  // 拿现在的订单对一遍记录：新的、改过的记成 pending，删掉的记成 left。只写变了的行。
  function mark(s) {
    dirty = false;
    transaction(s.db, () => {
      const rows = new Map(s.rows().map(row => [row.id, row]));
      const here = new Map(s.orders().filter(({ bucket }) => bucket === 'orders').map(({ order }) => [order.id, order]));
      here.forEach((order, id) => { if (isFormal(order) && !rows.has(id)) rows.set(id, { ...fresh(order), state:'new', result:{}, files:{} }); });
      rows.forEach((row, id) => {
        if (row.state === 'old') return;
        const order = here.get(id);
        const next = { ...row, todo:order ? pictureUrls(order).filter(url => !row.files[url]).length : 0 };
        let answerGone = false;
        if (order && isFormal(order)) {
          next.num = text(order.num);
          next.client = text(order.client);
          const changed = row.hash !== fingerprint(orderPayload(order, s.profile(order.client)), row.in_laicai);
          if (changed || !row.in_laicai && row.state === 'left') next.state = 'pending';
          // 人答的是改之前的那张单：单子又改了，旧的回答就不算，让来财重新问。
          answerGone = changed && Object.keys(row.answer || {}).length > 0;
          if (answerGone) next.answer = {};
          else if (row.result.status === 'ots_deleted') { next.state = 'sent'; next.result = {}; }
          if (next.state === 'pending' && row.state !== 'pending') { next.tries = 0; next.next_try = 0; }
        } else if (!row.in_laicai) {
          next.state = 'left';
        } else if (order) {
          if (row.state === 'pending') next.state = row.in_laicai === 'yes' ? 'sent' : 'left';
        } else {
          next.state = 'left';
          if (row.result.status !== 'removed') next.result = { status:'ots_deleted' };
        }
        if (['state', 'num', 'client', 'todo'].some(key => next[key] !== row[key]) || row.state === 'new' || answerGone) s.put(next);
      });
    });
  }

  const isOn = () => store()?.mode() === 'on';
  const holdUntil = () => Math.max(offlineUntil, limitedUntil);
  // 现在能不能传：能就给出库，不能（关着、停下了、在等）给 null。
  const ready = () => (isOn() && !stopped && now() >= holdUntil() ? store() : null);

  // 发一个请求。回 null：这一轮到此为止（没网、太频繁、要登录、要更新），以后什么时候再来已经记下了。
  async function ask(path, options) {
    let response;
    try { response = await send(path, options); } catch (_) { response = { status:0 }; }
    const { status, data } = response;
    // 来财的回答都带 ok；没有的是半路上别人回的（防火墙的拦截页、转发出错），当成暂时连不上，不算来财拒绝。
    const theirs = typeof data?.ok === 'boolean';
    // 403 forbidden：登录没问题，是来财里这个账号不是系统管理员，重新登录没有用。
    if (status === 403 && data?.error === 'forbidden') stopped = 'not_admin';
    else if (status === 401 || (status === 403 && theirs)) stopped = 'login';
    else if (status === 426) stopped = 'old_version';
    else if (status === 429) limitedUntil = now() + Math.min(3600, Math.max(1, Number(data?.retry_after_s) || 600)) * 1000;
    // 接口整个找不到（来财那边还没上线）也当成暂时连不上，不算这些单被拒绝。
    else if (!theirs || status >= 500 || status === 408 || (status === 404 && path === 'ots/orders')) {
      // 图片传不上去只让这张图片过一会儿再来，别的图片和订单照传。
      if (path !== 'ots/orders') return { status:0 };
      offlineTries += 1;
      offlineUntil = now() + wait(offlineTries);
    } else {
      stopped = '';
      offlineTries = 0;
      offlineUntil = 0;
      return response;
    }
    return null;
  }
  function askOrders(orders, dryRun) {
    const body = JSON.stringify({ v:1, dry_run:dryRun, orders });
    return ask('ots/orders', { method:'POST', headers:{ 'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(body) }, body, timeout:60000, deadline:90000 });
  }
  // 最多 20 张一次，总大小也有上限。
  function takeBatch(payloads) {
    let bytes = 0;
    const count = payloads.slice(0, maxBatch).findIndex((payload, index) => (bytes += Buffer.byteLength(JSON.stringify(payload))) > maxBatchBytes && index > 0);
    return payloads.slice(0, count < 0 ? maxBatch : count);
  }

  function settle(s, id, payload, result) {
    const row = s.row(id);
    if (!row) return;
    const { status } = result;
    const next = { ...row, tries:0, next_try:0, updated_at:now(), result };
    if (settledStatuses.includes(status)) Object.assign(next, { state:'sent', in_laicai:'yes', answer:{} });
    else if (status === 'conflict') Object.assign(next, { state:'needs-answer', in_laicai:'yes', answer:{} });
    // 选了客户以后还可能再问是不是同一张单：两次的回答要一起带上，所以 answer 留到写成为止。
    else if (questions.includes(status)) Object.assign(next, { state:'needs-answer', in_laicai:'' });
    else if (status === 'removed') Object.assign(next, { state:'left', in_laicai:'yes', answer:{} });
    else if (status === 'refused') Object.assign(next, { state:'refused', in_laicai:row.in_laicai === 'yes' ? 'yes' : '', answer:{} });
    else Object.assign(next, { state:'pending', result:row.result, tries:row.tries + 1, next_try:now() + wait(row.tries + 1) });
    if (next.state !== 'pending') next.hash = fingerprint(payload, next.in_laicai);
    s.put(next);
    dirty = true;
  }

  async function sendOrders(s) {
    const due = s.rows().filter(row => row.state === 'pending' && row.next_try <= now()).reverse();
    const payloads = due.map(row => {
      const order = s.order(row.id);
      return order && isFormal(order) ? { ...orderPayload(order, s.profile(order.client)), ...row.answer } : null;
    }).filter(Boolean);
    const odd = payloads.find(payload => !orderIdPattern.test(payload.id));
    if (odd) { settle(s, odd.id, odd, { status:'refused', message:'这张单的内部编号来财不认，复制成一张新单再试' }); return true; }
    const batch = takeBatch(payloads);
    if (!batch.length) return false;
    batch.forEach(payload => { const row = s.row(payload.id); if (!row.in_laicai) s.put({ ...row, in_laicai:'maybe' }); });
    const response = await askOrders(batch, false);
    s = store();
    if (!response || !s) return false;
    const results = new Map((Array.isArray(response.data?.results) ? response.data.results : []).map(item => [item?.id, item]));
    batch.forEach(({ pick:_, create_anyway:_1, use_ots:_2, keep_lai:_3, lai_seen:_4, ...payload }) => settle(s, payload.id, payload, response.status === 200
      ? results.get(payload.id) || { status:'retry' }
      : { status:'refused', message:text(response.data?.message) || '来财没有收下这张单' }));
    return true;
  }

  const hasPicture = row => row.in_laicai === 'yes' && row.todo > 0 && ['sent', 'needs-answer', 'refused'].includes(row.state);
  async function sendPicture(s) {
    const next = s.rows().filter(item => hasPicture(item) && item.next_try <= now()).sort((a, b) => a.tries - b.tries)
      .map(row => { const order = s.order(row.id); return { row, order, url:order && pictureUrls(order).find(item => !row.files[item]) }; }).find(item => item.url);
    if (!next) return false;
    const { row, order, url } = next;
    const done = entry => {
      const latest = store()?.row(row.id);
      if (!latest) return false;
      store().put({ ...latest, files:{ ...latest.files, [url]:entry }, todo:Math.max(0, latest.todo - 1), tries:0, next_try:0, updated_at:now() });
      return true;
    };
    let bytes;
    try { bytes = await fs.promises.readFile(imagePath(url)); } catch (_) { return done({ problem:'图片文件不在这台 Mac 上' }); }
    if (!bytes.length || bytes.length > maxImageBytes) return done({ problem:'图片太大，来财最多收 20 MB' });
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    if ((row.result.have_files || []).includes(sha) || Object.values(row.files).some(file => file.sha === sha)) return done({ sha });
    if (!ready()) return false;
    const query = new URLSearchParams({ order:row.id, sha, name:pictureName(order, url) });
    const response = await ask(`ots/files?${query}`, { method:'POST', headers:{ 'Content-Type':'application/octet-stream', 'Content-Length':bytes.length }, body:bytes, timeout:60000, deadline:180000 });
    if (!response) return false;
    if (!response.status) {
      const latest = store()?.row(row.id);
      if (latest) store().put({ ...latest, tries:latest.tries + 1, next_try:now() + wait(latest.tries + 1) });
      return Boolean(latest);
    }
    if (response.status === 200) return done({ sha });
    if (response.status === 404 || response.status === 410) {
      const latest = store()?.row(row.id);
      // 404：来财那边没有这张单了，整张单重新问一次；410：在来财被删了。
      if (latest) store().put(response.status === 410 ? { ...latest, state:'left', result:{ status:'removed' } } : { ...latest, state:'pending', hash:'', tries:latest.tries + 1, next_try:now() + wait(latest.tries + 1) });
      return Boolean(latest);
    }
    return done({ problem:response.status === 409 ? '来财里这张单的图片已经放满了' : '来财不收这种图片' });
  }

  async function loop() {
    for (;;) {
      const s = ready();
      if (!s) return;
      if (dirty) mark(s);
      if (await sendOrders(s)) continue;
      const still = ready();
      if (!still || !await sendPicture(still)) return;
    }
  }
  // 马上跑一轮；正在跑的那一轮每发完一次都会重新看有什么要传，所以不用排第二轮。
  function run() {
    clearTimeout(timer);
    if (!running) running = loop().catch(error => console.error(`来财同步：${error.message || error}`)).finally(() => { running = null; quietly(plan); });
    return running;
  }
  function runIn(ms) {
    clearTimeout(timer);
    timer = setTimeout(run, ms);
    timer.unref?.();
  }
  // 一轮跑完：还有没传的，到该再试的时候再来；都传完了也隔几分钟看一眼。
  function plan() {
    if (!isOn() || stopped) return;
    const waiting = store().rows().filter(row => row.state === 'pending' || hasPicture(row)).map(row => row.next_try);
    const next = dirty ? 0 : waiting.length ? Math.min(...waiting) : now() + tickMs;
    runIn(Math.max(Math.min(delayMs, 1000), Math.min(tickMs, Math.max(next, holdUntil()) - now())));
  }

  // 保存成功之后：只记哪些单变了，网络上的事过一会儿在后台做。replaced：整份数据被换掉（导入、恢复示例、撤销它们）。
  function afterSave({ replaced = false } = {}) {
    quietly(() => {
      const s = store();
      const mode = s?.mode();
      if (!mode) return;
      if (replaced) {
        if (mode === 'on') s.setMode('paused');
        transaction(s.db, () => markOld(s));
      }
      dirty = true;
      setImmediate(() => quietly(() => { if (dirty && store()) mark(store()); }));
      if (s.mode() === 'on' && !stopped) runIn(Math.max(delayMs, holdUntil() - now()));
    });
  }

  // 恢复备份：来财里有什么不会跟着备份倒回去，所以记录用恢复前的（keep），备份自己的只补没有的；然后停下等人再打开。
  function beforeRestore() {
    return quietly(() => { const s = store(); return s && { mode:s.mode(), rows:s.rows() }; });
  }
  function afterRestore(kept) {
    quietly(() => {
      const s = store();
      if (!s) return;
      const mode = kept?.mode || s.mode();
      if (!mode) return;
      s.setMode(mode === 'off' ? 'off' : 'paused');
      transaction(s.db, () => {
        (kept?.rows || []).forEach(s.put);
        markOld(s);
      });
      dirty = true;
    });
  }

  function setOn(on) {
    const s = needStore();
    const mode = s.mode();
    if (on && !mode) transaction(s.db, () => markOld(s));
    if (on) {
      s.setMode('on');
      stopped = '';
      dirty = true;
      run();
    } else if (mode) s.setMode('off');
    return status();
  }

  // 来财里已经有人录了同号的单：很可能就是这张，让人说「是同一张」。早就连着的单改号撞了别人的不算。
  const sameNumber = row => row.state === 'refused' && row.result.error === 'num_taken' && row.in_laicai !== 'yes';
  const view = row => ({
    id:row.id, num:row.num, client:row.client, state:row.state, ask:row.state === 'needs-answer' ? row.result.status : '', message:text(row.result.message),
    ...(row.result.candidates ? { candidates:row.result.candidates } : {}), ...(row.result.conflicts ? { conflicts:row.result.conflicts } : {}),
    ...(row.in_laicai === 'maybe' ? { unsure:true } : {}), ...(sameNumber(row) ? { sameNumber:true } : {}),
    pictureProblems:Object.values(row.files).map(file => file.problem).filter(Boolean)
  });
  const waitingFor = row => ['pending', 'needs-answer', 'refused'].includes(row.state) || (row.state === 'sent' && row.todo > 0);
  function status(orderId) {
    const s = needStore();
    const mode = s.mode() || 'off';
    if (orderId) {
      const row = s.row(orderId);
      return { ok:true, mode, order:row ? { ...view(row), status:text(row.result.status), waiting:waitingFor(row) } : null };
    }
    if (dirty && s.mode()) mark(s);
    const rows = s.rows();
    return {
      ok:true, mode, problem:stopped || (offlineTries ? 'offline' : ''),
      sent:rows.filter(row => row.state === 'sent' && !row.todo).length,
      waiting:rows.filter(waitingFor).length,
      moving:mode === 'on' && !stopped && rows.some(row => row.state === 'pending' || (row.state === 'sent' && row.todo > 0)),
      asks:rows.filter(row => ['needs-answer', 'refused'].includes(row.state)).map(view),
      deleted:rows.filter(row => row.state === 'left' && row.result.status === 'ots_deleted').map(view),
      pictures:rows.filter(row => row.state !== 'left').map(view).filter(row => row.pictureProblems.length)
    };
  }

  // choice：customer（选了哪位客户）、create（是另一张单）、same（就是同一张，不传）、ots / laicai（两边不一样，用哪边的）。
  // 带 locked 的几项（例如来财自己记过收款的金额）来财不让改：选了用 OTS 的，这几项也以来财为准。
  // lai_seen：人看到的来财的值；来财后来又改了的话，那边会再问一次。
  function answer({ id, choice, customerId } = {}) {
    const s = needStore();
    const row = s.row(id);
    const asked = row?.state === 'needs-answer' ? row.result.status : '';
    const conflicts = row?.result.conflicts || [];
    const fields = items => items.map(item => item.field);
    const open = conflicts.filter(item => !item.locked);
    const locked = conflicts.filter(item => item.locked);
    const given = asked === 'customer_choice' && choice === 'customer' && (row.result.candidates || []).some(item => item.id === customerId && item.where === 'live') ? { pick:{ customer_id:customerId } }
      : asked === 'possible_duplicate' && choice === 'create' ? { create_anyway:true }
        : asked === 'conflict' && choice === 'ots' && open.length ? { use_ots:fields(open), lai_seen:Object.fromEntries(open.map(item => [item.field, item.lai])), ...(locked.length ? { keep_lai:fields(locked) } : {}) }
          : asked === 'conflict' && choice === 'laicai' ? { keep_lai:fields(conflicts) } : null;
    if (choice === 'same' && (asked === 'possible_duplicate' || (row && sameNumber(row)))) s.put({ ...row, state:'old', result:{ status:'same_order' }, answer:{}, updated_at:now() });
    else if (given) s.put({ ...row, state:'pending', answer:{ ...row.answer, ...given }, tries:0, next_try:0, updated_at:now() });
    else fail('这张单的情况变了，请再看一下', 409);
    run();
    return status();
  }

  // 有 id：这张单重新传（传不上去的图片也再试一次）；没有 id：没网的时候不等了，马上再试。
  function retry({ id } = {}) {
    const s = needStore();
    offlineUntil = 0;
    if (stopped === 'not_admin') stopped = '';
    if (id) {
      const row = s.row(id);
      if (!row || row.state === 'old' || row.state === 'left') fail('这张单现在不用重试', 409);
      const files = Object.fromEntries(Object.entries(row.files).filter(([, file]) => !file.problem));
      s.put({ ...row, files, state:'pending', answer:{}, tries:0, next_try:0, updated_at:now() });
      dirty = true;
    }
    run();
    return status();
  }

  // 只比不写：最近 60 天的正式订单，开关关着也能跑。
  async function trial() {
    const s = needStore();
    const wasStopped = stopped;
    const from = localDate(new Date(now() - trialDays * 24 * minutes(60)));
    let left = s.orders().filter(({ bucket, order }) => bucket === 'orders' && isFormal(order)).map(({ order }) => orderPayload(order, s.profile(order.client)))
      .filter(payload => payload.created_at >= from && orderIdPattern.test(payload.id));
    const total = left.length;
    const items = [];
    while (left.length) {
      const batch = takeBatch(left);
      left = left.slice(batch.length);
      const response = await askOrders(batch, true);
      if (!response) {
        fail(stopped === 'login' ? loginText : stopped === 'not_admin' ? notAdminText : stopped ? '请先更新 OTS' : limitedUntil > now() ? `试得太频繁了，请 ${Math.ceil((limitedUntil - now()) / minutes(1))} 分钟后再试` : '连不上来财，请检查网络后再试', 502);
      }
      if (response.status !== 200 || !Array.isArray(response.data?.results)) fail(text(response.data?.message) || '来财没有给出结果，请稍后再试', 502);
      const results = new Map(response.data.results.map(item => [item?.id, item]));
      batch.forEach(payload => {
        const result = results.get(payload.id) || {};
        items.push({
          id:payload.id, num:payload.num, client:payload.customer.name, amount:payload.amount, currency:payload.currency,
          status:text(result.status) || 'retry', customer:text(result.customer), message:text(result.message), candidates:Array.isArray(result.candidates) ? result.candidates : []
        });
      });
    }
    if (wasStopped && isOn()) run();
    return { ok:true, days:trialDays, total, items };
  }

  // 启动时、重新登录以后：不等，过一小会儿就接着传。
  function resume() {
    stopped = '';
    offlineUntil = 0;
    quietly(() => { if (isOn()) runIn(Math.min(delayMs, 3000)); });
  }

  return { afterSave, beforeRestore, afterRestore, setOn, status, answer, retry, trial, resume, idle:() => running || Promise.resolve() };
}

module.exports = { createLaicaiSync, orderPayload, isDemoOrder };
