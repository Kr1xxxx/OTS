// A stand-in for 来财's device API on loopback, for the order-sync tests: the two routes OTS sends to, as far as the
// tests need them. orders: what "来财" holds (by OTS order id); rule(order): what to answer instead of writing it;
// reply(req): a whole response instead of the normal one ({ status, data }), also as a promise, 'hang' (never answers) or 'drop' (does
// the work, then cuts the connection, so the answer is lost).
const crypto = require('node:crypto');
const http = require('node:http');

async function startLaicai({ token = 'L'.repeat(43) } = {}) {
  const laicai = { token, orders:new Map(), calls:[], pictures:[], rule:() => null, reply:() => null };
  const handle = (kind, url, headers, body) => {
    if (headers.authorization !== `Bearer ${laicai.token}`) return { status:401, data:{ ok:false, error:'login_required' } };
    if (kind === 'orders') {
      const { dry_run, orders } = JSON.parse(body);
      return { status:200, data:{ ok:true, dry_run, results:orders.map(order => {
        const known = laicai.orders.get(order.id);
        const said = laicai.rule(order, known);
        if (said) return { id:order.id, ...said };
        if (!dry_run) laicai.orders.set(order.id, { files:new Set(), ...known, order });
        return { id:order.id, status:known ? 'updated' : 'created', lai_id:`ots-${order.id}`, num:order.num, customer:'new', customer_name:order.customer.name, have_files:[...(known?.files || [])] };
      }) } };
    }
    const known = laicai.orders.get(url.searchParams.get('order'));
    const sha = crypto.createHash('sha256').update(body).digest('hex');
    if (!known) return { status:404, data:{ ok:false, error:'not_found' } };
    if (sha !== url.searchParams.get('sha')) return { status:400, data:{ ok:false, error:'bad_sha' } };
    if (body.subarray(0, 4).toString() === 'avif') return { status:400, data:{ ok:false, error:'bad_image' } };
    known.files.add(sha);
    laicai.pictures.push({ order:url.searchParams.get('order'), name:url.searchParams.get('name'), sha });
    return { status:200, data:{ ok:true, status:'stored' } };
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const body = Buffer.concat(chunks);
      const kind = url.pathname.endsWith('/ots/orders') ? 'orders' : url.pathname.endsWith('/ots/files') ? 'files' : 'other';
      // 登录（login）给出现在的令牌，别的都说好。
      if (kind === 'other') { res.writeHead(200, { 'Content-Type':'application/json' }); return res.end(JSON.stringify({ ok:true, token:laicai.token, device_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', user:{ name:'Kris' } })); }
      const call = { kind, body:kind === 'orders' ? JSON.parse(body) : null, headers:req.headers, name:url.searchParams.get('name') };
      laicai.calls.push(call);
      const told = await laicai.reply(call);
      if (told === 'hang') return undefined;
      const answer = told && told !== 'drop' ? told : handle(kind, url, req.headers, body);
      if (told === 'drop') return req.socket.destroy();
      res.writeHead(answer.status, { 'Content-Type':'application/json' });
      return res.end(JSON.stringify(answer.data || {}));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  laicai.url = `http://127.0.0.1:${server.address().port}/api/device/`;
  // Every order sent for real so far, in order.
  laicai.sent = () => laicai.calls.filter(call => call.kind === 'orders' && !call.body.dry_run).flatMap(call => call.body.orders);
  laicai.dropAll = () => server.closeAllConnections();
  laicai.close = () => { server.closeAllConnections(); server.close(); };
  return laicai;
}

const waitFor = async (check, label) => {
  for (let i = 0; i < 400; i++) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out: ${label}`);
};

module.exports = { startLaicai, waitFor };
