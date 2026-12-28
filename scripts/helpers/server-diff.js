// Runs one script of requests against two servers, each with its own copy of the same data folder, and lists every
// difference: answers, headers, what the servers print, requests they send out, every cell of every database, every file.
// scripts/server-diff.js is the command, helpers/server-diff-scenarios.js holds the scripts.
//
// Two runs of one server are never byte for byte the same (times, random ids, ports). What may differ is listed in
// createNormalizer, FRAMING_HEADERS, rewrittenInBackground and settleOrder below and nowhere else: a value that is not in those lists is compared as it is.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { freePortSync } = require('./free-port');
const { spawnServer, askWhatsAppHost } = require('./start-server');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const token = 'server-diff-token-0123456789abcdef';
const nonce = 'server-diff-instance-nonce';

// How the body is cut up on the wire, and the time of the answer. The client gets the same body either way.
const FRAMING_HEADERS = new Set(['date', 'content-length', 'transfer-encoding']);

function localStamp(date) {
  const pad = number => String(number).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

// Replaces what may differ between two runs by names that are the same on both sides:
// - moments between the start of the run and now, in the four ways the server writes them (ISO, milliseconds, local
//   "2026-12-28 09:00:00", the stamp in a file name); any other moment stays as it is;
// - a backup made during the run: <backup 1>, <backup 2>... in the order they first turn up, its "-before-..." kept;
// - random ids the server made (UUID, c + 18 hex digits, 24 hex digits behind "trade-order-test-", the first 6 digits of
//   the database id in a backup's name), numbered the same way; ids the script itself sent stay as they are;
// - this side's folders, ports and process numbers, and the names of temporary files.
function createNormalizer(side) {
  const startedAt = Math.floor(Date.now() / 1000) * 1000;
  const names = new Map();
  const counts = {};
  const nameOf = (kind, value) => {
    const key = `${kind} ${value}`;
    if (!names.has(key)) names.set(key, `<${kind} ${counts[kind] = (counts[kind] || 0) + 1}>`);
    return names.get(key);
  };
  const during = ms => ms >= startedAt && ms <= Date.now() + 2000;
  const stampDuring = stamp => {
    const [, y, mo, d, h, mi, s] = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/.exec(stamp);
    return during(new Date(+y, mo - 1, +d, +h, +mi, +s).getTime());
  };
  const id = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\\bc[0-9a-f]{18}\\b|(?<=trade-order-test-)[0-9a-f]{24}';
  const rules = [
    ['trade-order-data-(\\d{8}-\\d{6})((?:-[0-9a-f]{6})?)((?:-before-[a-z]+)?)((?:-\\d+)?)(?=\\.(?:sqlite|json))', (text, [stamp, tag, before, copy]) => {
      if (!stampDuring(stamp)) return text;
      const own = tag && tag.slice(1) === side.databaseTag() ? '-<database>' : tag;
      return `trade-order-data-${nameOf('backup', stamp + copy)}${own}${before}`;
    }],
    ['(?<="p?pid":)\\d+(?=[,}])', () => '<process>'],
    ['(?<="port":)(\\d+)', (text, [port]) => (side.ports.has(Number(port)) ? `<${side.ports.get(Number(port))}>` : text)],
    [id, text => (side.sent.has(text) ? text : nameOf('id', text))],
    ['\\b\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z', text => (during(Date.parse(text)) ? '<now>' : text)],
    ['\\b\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d\\b', text => (during(new Date(text.replace(' ', 'T')).getTime()) ? '<now>' : text)],
    ['\\b\\d{8}-\\d{6}\\b', text => (stampDuring(text) ? '<now>' : text)],
    ['\\b\\d{13}(?=\\.0\\b|\\b)', text => (during(Number(text)) ? '<now>' : text)],
    ['(?<=ots-feishu-)[A-Za-z0-9]{6,12}\\b', () => '<temp>'],
    // Node hands its own folder to lark-cli, for the lark-cli that npm installed. The Rust server has none to hand on.
    // Where Node's folder comes first in PATH already (GitHub's machines), it is there twice.
    [`PATH=(?:${path.dirname(process.execPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:)+`, () => 'PATH='],
    // How long a call to the AI took, where there is somebody to call.
    ['(?<="durationMs":\\s?)\\d+', text => (side.values.ai ? '<ms>' : text)],
    ['(127\\.0\\.0\\.1|localhost):(\\d+)', (text, [host, port]) => (side.ports.has(Number(port)) ? `${host}:<${side.ports.get(Number(port))}>` : text)]
  ];
  // One pass over the text, so that what one rule wrote is not read by the next.
  const groups = rules.map(([pattern]) => new RegExp(`${pattern}|`).exec('').length - 1);
  const pattern = new RegExp(rules.map(([source]) => `(${source})`).join('|'), 'g');
  return text => {
    return String(text).replaceAll(side.home, '<home>').replace(pattern, (match, ...found) => {
      let at = 0;
      for (const [index, [, handle]] of rules.entries()) {
        if (found[at] !== undefined) return handle(match, found.slice(at + 1, at + 1 + groups[index]));
        at += groups[index] + 1;
      }
      return match;
    });
  };
}

// Tables whose rows background work replaces, with their key: the row order is the order in which that work finished.
const rewrittenInBackground = { laicai_sync_orders:'id' };

// The same rows in an answer come newest first, to the millisecond: rows of one batch come in either order.
function settleOrder(target, json, text) {
  if (!String(target).startsWith('/api/laicai-sync') || !json) return text;
  const before = JSON.stringify(json);
  for (const list of ['asks', 'deleted', 'pictures']) json[list]?.sort((a, b) => (a.id < b.id ? -1 : 1));
  const after = JSON.stringify(json);
  return after === before ? text : after;
}

// Every table, row and cell of one database file, with the storage class and SQLite's own literal of each value.
function dumpDatabase(file, normalize) {
  const copies = fs.mkdtempSync(path.join(os.tmpdir(), 'server-diff-db-'));
  try {
    // A copy: opening the server's own file would leave -wal and -shm files in its folder.
    for (const suffix of ['', '-wal']) if (fs.existsSync(file + suffix)) fs.copyFileSync(file + suffix, path.join(copies, `db${suffix}`));
    const db = new DatabaseSync(path.join(copies, 'db'));
    try {
      const lines = ['encoding', 'page_size', 'auto_vacuum', 'journal_mode', 'user_version', 'application_id', 'integrity_check'].map(name => `pragma ${name} = ${Object.values(db.prepare(`PRAGMA ${name}`).get())[0]}`);
      const quote = name => `"${name.replaceAll('"', '""')}"`;
      const objects = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type DESC, name').all();
      objects.forEach(item => lines.push(`${item.type} ${item.name}: ${item.sql}`));
      for (const { name } of objects.filter(item => item.type === 'table')) {
        const columns = db.prepare(`PRAGMA table_info(${quote(name)})`).all().map(column => column.name);
        const cells = columns.map((column, index) => `typeof(${quote(column)}) || ' ' || quote(${quote(column)}) AS c${index}`);
        // In the order they were written (the ones background work rewrites: by key), but counted from 1: rewriting a row uses up a rowid, and nobody reads those.
        db.prepare(`SELECT ${cells.join(', ')} FROM ${quote(name)} ORDER BY ${rewrittenInBackground[name] || 'rowid'}`).all()
          .forEach((row, at) => columns.forEach((column, index) => lines.push(`${name}[${at + 1}].${column} = ${row[`c${index}`]}`)));
      }
      // One line each, also for values with line breaks in them.
      return normalize(lines.map(line => line.replaceAll('\\', '\\\\').replaceAll('\n', '\\n')).join('\n')).split('\n');
    } finally { db.close(); }
  } catch (error) {
    return [`not a database: ${error.message}`, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  } finally { fs.rmSync(copies, { recursive:true, force:true }); }
}

function isDatabase(file) {
  const descriptor = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(16);
    fs.readSync(descriptor, head);
    return head.toString('latin1') === 'SQLite format 3\0';
  } finally { fs.closeSync(descriptor); }
}

// The data folder as lines: each name with its kind, permissions and number of links, then what is in it.
function dumpFolder(side) {
  const lines = [];
  const walk = (dir, shown) => {
    const entries = fs.readdirSync(dir).map(name => ({ name, shown:side.normalize(name) }));
    // Sorted by the normalized name, backups by their real one, so random names do not decide the order.
    entries.sort((a, b) => (/<backup/.test(a.shown) && /<backup/.test(b.shown) ? a.name < b.name : a.shown < b.shown) ? -1 : 1);
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      const stat = fs.lstatSync(file);
      const label = `${shown}/${entry.shown}`;
      const kind = stat.isDirectory() ? 'folder' : stat.isSymbolicLink() ? 'link' : 'file';
      lines.push(`${label}: ${kind} ${(stat.mode & 0o7777).toString(8)}${kind === 'file' ? ` links ${stat.nlink}` : ''}`);
      if (kind === 'folder') walk(file, label);
      else if (kind === 'link') lines.push(`${label} -> ${side.normalize(fs.readlinkSync(file))}`);
      // SQLite's own side files change with every read; whether they are there is what matters.
      else if (/\.sqlite-(?:wal|shm)$/.test(entry.name)) continue;
      else if (stat.size && isDatabase(file)) dumpDatabase(file, side.normalize).forEach(line => lines.push(`${label} ${line}`));
      else {
        const bytes = fs.readFileSync(file);
        const text = bytes.toString('utf8');
        // Text is compared as text, because times and ids in it are named; anything else by size and hash.
        if (Buffer.from(text).equals(bytes) && !text.includes('\0') && bytes.length < 1024 * 1024) lines.push(`${label} = ${JSON.stringify(side.normalize(text))}`);
        else lines.push(`${label} = ${bytes.length} bytes, sha256 ${crypto.createHash('sha256').update(bytes).digest('hex')}`);
      }
    }
  };
  walk(side.home, '');
  return lines;
}

class Side {
  constructor(name, bin, root, env) {
    this.name = name;
    this.bin = bin;
    // The two folders have names of the same length, so texts with a path in them are equally long.
    this.home = path.join(root, name);
    this.dir = path.join(this.home, 'data');
    fs.mkdirSync(this.dir, { recursive:true });
    this.extraEnv = env;
    this.ports = new Map();
    this.sent = new Set();
    this.outbound = [];
    this.output = '';
    this.last = null;
    this.values = {};
    this.normalize = createNormalizer(this);
  }
  // Halfway through a restore the file is not in its place: the last id seen counts then.
  databaseTag() {
    try { this.tag = JSON.parse(fs.readFileSync(path.join(this.dir, 'sqlite-storage.json'), 'utf8')).databaseId.replaceAll('-', '').slice(0, 6); } catch (_) { /* missing or cut off */ }
    return this.tag;
  }
  env() {
    const env = {
      PATH:process.env.PATH, HOME:this.home, TMPDIR:process.env.TMPDIR || os.tmpdir(), TZ:process.env.TZ, LANG:'zh_CN.UTF-8',
      TRADE_APP_PORT:String(this.port), TRADE_APP_DATA_DIR:this.dir, TRADE_API_TOKEN:token, TRADE_INSTANCE_NONCE:nonce,
      TRADE_APP_NO_OPEN:'1', TRADE_EXPORT_DIR:path.join(this.home, 'downloads'), TRADE_EXPORT_NO_REVEAL:'1', TRADE_RATES_OFFLINE:'1',
      // A comparison that is killed must not leave its servers behind.
      TRADE_APP_EXIT_WITH_PARENT:'1',
      ...Object.fromEntries(Object.entries(this.extraEnv).map(([key, value]) => [key, typeof value === 'function' ? value(this) : value]))
    };
    // The shifted clock of the Clock workflow (helpers/shift-clock.js).
    for (const key of ['NODE_OPTIONS', 'OTS_TEST_CLOCK_OFFSET']) if (process.env[key]) env[key] = process.env[key];
    return env;
  }
  async start({ fault = '' } = {}) {
    this.port = freePortSync();
    this.ports.set(this.port, 'port');
    this.agent = new http.Agent({ keepAlive:true, maxSockets:1 });
    this.child = spawnServer({ env:this.env(), stdio:['ignore', 'pipe', 'pipe'] }, { bin:this.bin, fault });
    for (const stream of ['stdout', 'stderr']) this.child[stream].on('data', chunk => { this.output += chunk; });
    this.ended = new Promise(resolve => this.child.once('exit', (code, signal) => resolve(signal || code)));
    let up = false;
    const over = this.ended.then(how => { if (!up) throw new Error(`${this.name} did not start (${how}): ${this.output}`); });
    over.catch(() => {});
    const poll = async () => {
      for (let tries = 0; tries < 600; tries++) {
        const open = await new Promise(resolve => {
          const socket = net.connect(this.port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
          socket.once('error', () => resolve(false));
        });
        if (open) { up = true; return; }
        await sleep(25);
      }
      throw new Error(`${this.name} did not open its port: ${this.output}`);
    };
    await Promise.race([poll(), over]);
  }
  // One more server on the same folder, which has to give up: what it said and how it ended.
  async startAnother(port = freePortSync()) {
    const child = spawnServer({ env:{ ...this.env(), TRADE_APP_PORT:String(port) }, stdio:['ignore', 'pipe', 'pipe'] }, { bin:this.bin });
    const limit = setTimeout(() => child.kill('SIGKILL'), 10000);
    let output = '';
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => { output += chunk; });
    const how = await new Promise(resolve => child.once('close', (code, signal) => resolve(signal || code)));
    clearTimeout(limit);
    return `${how} ${withoutNodeWarning(this.normalize(output))}`;
  }
  async stop(signal = 'SIGTERM') {
    if (!this.child) return null;
    this.child.kill(signal);
    const how = await this.ended;
    this.child = null;
    this.agent.destroy();
    return how;
  }
  request({ method = 'GET', path:target, headers = {}, body, auth = true, adjust = null }) {
    const data = body === undefined ? null : Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body);
    // Ids the script sends are the same on both sides and are compared as they are; ids it read from an answer are not.
    return new Promise((resolve, reject) => {
      const req = http.request({
        host:'127.0.0.1', port:this.port, agent:this.agent, method, path:target,
        headers:{ ...(auth ? { Authorization:`Bearer ${token}` } : {}), ...(data === null ? {} : { 'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(data) }), ...headers }
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          let text = bytes.toString('utf8');
          const whole = Buffer.from(text).equals(bytes);
          const lines = [];
          for (let at = 0; at < res.rawHeaders.length; at += 2) {
            const name = res.rawHeaders[at].toLowerCase();
            if (!FRAMING_HEADERS.has(name)) lines.push(`${name}: ${this.normalize(res.rawHeaders[at + 1])}`);
          }
          let json = null;
          try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
          text = settleOrder(target, json, text);
          this.last = json;
          if (adjust && json) adjust(json, this);
          const shown = adjust && json ? this.normalize(JSON.stringify(json)) : !whole || bytes.length > 512 * 1024
            ? `${bytes.length} bytes, sha256 ${crypto.createHash('sha256').update(bytes).digest('hex')}` : this.normalize(text);
          resolve({ json, lines:[`${res.statusCode} ${res.statusMessage}`, ...lines.sort(), shown] });
        });
      });
      req.on('error', reject);
      req.end(data ?? undefined);
    });
  }
}

// A local service both sides may call instead of the real one. What each side sends is recorded and compared.
// handler(request) → { status, headers, body } | 'drop' | 'hang'; request: { method, url, headers, body, side }.
// Node says this about its SQLite module; it is about Node, not about the server.
const withoutNodeWarning = output => output.split('\n').filter(line => line && !/ExperimentalWarning: SQLite|--trace-warnings/.test(line)).map(line => line.replace(/^\(node:\d+\) /, '')).join('\n');

// A key and a certificate for 127.0.0.1, and the authority that signed it for NODE_EXTRA_CA_CERTS. Made anew each time, good for two days.
function certificates(dir) {
  const file = name => path.join(dir, name);
  const openssl = (...args) => execFileSync('openssl', args, { stdio:['ignore', 'pipe', 'pipe'] });
  const key = name => ['-newkey', 'rsa:2048', '-nodes', '-keyout', file(`${name}.key`)];
  fs.writeFileSync(file('leaf.cnf'), 'basicConstraints=CA:FALSE\nsubjectAltName=IP:127.0.0.1\n');
  openssl('req', '-x509', ...key('ca'), '-subj', '/CN=OTS test', '-days', '2', '-out', file('ca.pem'));
  openssl('req', ...key('leaf'), '-subj', '/CN=127.0.0.1', '-out', file('leaf.csr'));
  openssl('x509', '-req', '-in', file('leaf.csr'), '-CA', file('ca.pem'), '-CAkey', file('ca.key'), '-set_serial', '2', '-days', '2', '-extfile', file('leaf.cnf'), '-out', file('leaf.pem'));
  return { authority:file('ca.pem'), key:fs.readFileSync(file('leaf.key')), cert:fs.readFileSync(file('leaf.pem')) };
}

async function startStandIn(name, sides, handler, tls) {
  const servers = await Promise.all(sides.map(async side => {
    const server = (tls ? https : http).createServer({ keepAliveTimeout:0, ...tls }, (req, res) => {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        side.outbound.push([
          `${name} ${req.method} ${side.normalize(req.url)}`,
          ...Object.entries(req.headers).map(([key, value]) => `  ${key}: ${side.normalize(value)}`).sort(),
          Buffer.from(text).equals(body) ? `  ${side.normalize(text)}` : `  ${body.length} bytes, sha256 ${crypto.createHash('sha256').update(body).digest('hex')}`
        ].join('\n'));
        const answer = handler({ method:req.method, url:req.url, headers:req.headers, body, side });
        if (answer === 'drop') return req.socket.destroy();
        if (answer === 'hang') return undefined;
        res.writeHead(answer.status || 200, { 'Content-Type':'application/json', ...answer.headers });
        if (answer.cut) return res.write('{"shipments":[', () => req.socket.destroy());
        return res.end(Buffer.isBuffer(answer.body) || typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {}));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    side.ports.set(server.address().port, name);
    side.values[name] = `http${tls ? 's' : ''}://127.0.0.1:${server.address().port}`;
    return server;
  }));
  return () => servers.forEach(server => { server.closeAllConnections(); server.close(); });
}

// Raw answers without what may differ between two servers: the date, and whether a body comes in chunks or with its length.
function withoutFraming(bytes) {
  let rest = bytes;
  let out = '';
  while (rest.startsWith('HTTP/')) {
    const end = rest.indexOf('\r\n\r\n');
    if (end < 0) break;
    const head = rest.slice(0, end);
    rest = rest.slice(end + 4);
    const length = /^content-length: (\d+)$/im.exec(head);
    let body = '';
    if (/^transfer-encoding: chunked$/im.test(head)) {
      for (let size = 1; size > 0;) {
        const line = /^([0-9a-f]+)\r\n/i.exec(rest);
        if (!line) break;
        size = parseInt(line[1], 16);
        body += rest.slice(line[0].length, line[0].length + size);
        rest = rest.slice(line[0].length + size + 2);
      }
    } else if (length) {
      body = rest.slice(0, Number(length[1]));
      rest = rest.slice(body.length);
    }
    out += `${head.split('\r\n').filter(line => !FRAMING_HEADERS.has(line.split(':')[0].toLowerCase())).join('\r\n')}\r\n\r\n${body}`;
  }
  return out + rest;
}

function firstDifference(a, b) {
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const cut = text => `${at > 100 ? '…' : ''}${text.slice(Math.max(0, at - 100), at + 160)}${text.length > at + 160 ? '…' : ''}`;
  return [cut(a), cut(b)];
}

// What the scripts in server-diff-scenarios.js are written with.
class Pair {
  constructor({ scenario, bins, root, hit, show, partial = false }) {
    this.root = root;
    this.sides = bins.map((bin, index) => new Side('ab'[index], bin, root, scenario.env || {}));
    this.hit = hit;
    this.show = show;
    this.differences = [];
    this.steps = 0;
    this.standIns = [];
    this.partial = partial;
    this.nodeSaves = scenario.nodeSaves;
    this.skipped = 0;
  }
  each(work) { return Promise.all(this.sides.map(work)); }
  compare(what, a, b) {
    if (a === b) return;
    const [left, right] = firstDifference(a, b);
    this.differences.push(`${what}\n    A: ${left}\n    B: ${right}`);
  }
  compareLines(what, a, b, limit = 20) {
    const index = new Map(b.map((line, at) => [line.split(' = ')[0], at]));
    let shown = 0;
    const add = (label, left, right) => { if (shown++ < limit) this.compare(`${what}: ${label}`, left, right); };
    a.forEach(line => {
      const key = line.split(' = ')[0];
      const other = index.has(key) ? b[index.get(key)] : '(missing)';
      index.delete(key);
      if (other !== line) add(key.slice(0, 200), line, other);
    });
    index.forEach(at => add('only in B', '(missing)', b[at]));
    if (!shown) this.compare(`${what}: order of the lines`, a.join('\n'), b.join('\n'));
    if (shown > limit) this.differences.push(`${what}: ${shown - limit} more`);
  }
  // Values of the script's own that look like something the server makes up.
  known(...ids) { this.sides.forEach(side => ids.forEach(id => side.sent.add(id))); return ids[0]; }
  // Two backups in one second get "-2" in the second one's name; at the start of a second there is time for one.
  async freshSecond() { await sleep(1010 - Date.now() % 1000); }
  async request(input) {
    const route = `${input.method || 'GET'} ${String(typeof input.path === 'function' ? '' : input.path).split('?')[0]}`;
    this.hit.add(route);
    if (input.fresh) await this.freshSecond();
    const label = input.label || `${++this.steps}. ${input.method || 'GET'} ${typeof input.path === 'string' ? input.path.slice(0, 100) : '(path of the side)'}`;
    const answers = await this.ask(async side => {
      const own = key => (typeof input[key] === 'function' ? input[key](side) : input[key]);
      const ready = { ...input, path:own('path'), body:own('body'), headers:own('headers') };
      input.before?.(side);
      try { return await side.request(ready); } catch (error) { return { json:null, lines:[`no answer: ${error.code || error.message}`] }; }
    }, input);
    if (!answers) return [null, null];
    if (this.partial) this.leaveOutBackups(answers);
    const [a, b] = answers.map(answer => answer.lines);
    if (this.show) this.show(`${label}\n    ${a[0]} ${a.at(-1).slice(0, 300)}`);
    if (!input.quiet) a.forEach((line, at) => this.compare(label, line, b[at] ?? '(missing)'));
    if (!input.quiet && b.length > a.length) this.compare(label, '(missing)', b.slice(a.length).join('\n'));
    return answers.map(answer => answer.json);
  }
  // Every write to the stores makes a backup too. While the second program cannot (`partial`), what it says about that is
  // left out of the answers, and the backups out of the folders.
  leaveOutBackups(answers) {
    this.noBackups ||= answers[1].json?.backup?.message === 'not ported yet';
    if (!this.noBackups) return;
    for (const { lines } of answers) lines[lines.length - 1] = lines.at(-1).replace(/,"backup":\{.*(?=\}$)|(?<="backups":)\{[^{}]*\}/, '');
  }
  get(target, more = {}) { return this.request({ path:target, ...more }); }
  post(target, body = {}, more = {}) { return this.request({ method:'POST', path:target, body, ...more }); }
  // Asks until the answer passes (background work), then compares that answer.
  async until(target, test, label = target) {
    if (this.partial && !await this.ask(side => side.request({ path:target }))) return [null, null];
    await this.each(async side => {
      for (let tries = 0; tries < 400; tries++) {
        const { json } = await side.request({ path:target });
        if (test(json, side)) return;
        await sleep(25);
      }
      this.differences.push(`${label}: ${side.name} never got there; last answer ${JSON.stringify(side.last)}`);
    });
    return this.get(target);
  }
  // The answer about disk usage counts blocks. Those are settled once a file is written out, except that a file in many
  // pieces needs a block or two more to list them, which is chance: those are taken off (only databases get there).
  async diskUsage() {
    const extra = side => {
      const sums = { database:0, backups:0 };
      const walk = dir => fs.readdirSync(dir, { withFileTypes:true }).forEach(entry => {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) return walk(file);
        if (!entry.isFile()) return undefined;
        const descriptor = fs.openSync(file, 'r');
        try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
        if (!/\.sqlite(?:-wal)?$/.test(file)) return undefined;
        const { blocks, size, blksize } = fs.statSync(file);
        sums[dir === side.dir ? 'database' : 'backups'] += blocks * 512 - Math.ceil(size / blksize) * blksize;
        return undefined;
      });
      walk(side.home);
      return sums;
    };
    return this.request({ path:'/api/storage-usage', before:side => { side.values.extraBlocks = extra(side); }, adjust:(answer, side) => {
      const { database, backups } = side.values.extraBlocks;
      if (!answer.database) return;
      answer.database.bytes -= database;
      answer.backups.bytes -= backups;
      answer.total -= database + (answer.backups.otherDisk ? 0 : backups);
    } });
  }
  // Asks both. While the second program is still being written (`partial`) it is asked first, and what it answers with
  // "not ported yet" the first one is not asked at all: its data would run ahead. Then there is no answer (null).
  // A request both have to refuse (`refused`) is never skipped: one that comes as far as a missing route got past a check.
  async ask(work, { refused = false } = {}) {
    if (!this.partial || refused) return this.each(work);
    const [a, b] = this.sides;
    const second = await work(b);
    if (second.lines?.[0].startsWith('501 ')) { this.skipped += 1; return null; }
    return [await work(a), second];
  }
  // While the second program is not finished: what it cannot do yet, and the rest of a script needs, Node does in both folders.
  // Only for scripts that say so (`nodeSaves`), because every change of program is a restart, and Node's makes a backup.
  async withNode(work) {
    const { sides:[, second], partial } = this;
    if (!partial || !this.nodeSaves) return work();
    this.noBackups = true;
    const { bin } = second;
    const change = async (program, still) => { await this.stop(); second.bin = program; this.partial = still; await this.start(); };
    await change('', false);
    try { return await work(); } finally { await change(bin, partial); }
  }
  // Bytes as they are, for requests no client library would send.
  async raw(text, label) {
    const [a, b] = await this.each(side => new Promise(resolve => {
      const socket = net.connect(side.port, '127.0.0.1', () => socket.write(text.replaceAll('<port>', String(side.port)).replaceAll('<token>', token)));
      let answer = '';
      const done = () => { clearTimeout(timer); socket.destroy(); resolve(side.normalize(withoutFraming(answer))); };
      const timer = setTimeout(done, 1500);
      socket.on('data', chunk => { answer += chunk.toString('latin1'); });
      socket.on('close', done);
      socket.on('error', done);
    }));
    if (this.show) this.show(`raw ${label}\n    ${JSON.stringify(a.slice(0, 80))}`);
    this.compare(`raw ${label}`, a, b);
  }
  async host(action, payload, { env = {} } = {}) {
    const answers = this.sides.map(side => {
      try { return askWhatsAppHost(action, typeof payload === 'function' ? payload(side) : payload, { env:{ ...side.env(), ...env }, bin:side.bin }); } catch (error) { return { failed:error.message }; }
    });
    if (this.show) this.show(`whatsapp host ${action}\n    ${JSON.stringify(answers[0]).slice(0, 300)}`);
    this.compare(`whatsapp host ${action}`, ...this.sides.map((side, index) => side.normalize(JSON.stringify(answers[index]))));
    return answers;
  }
  async standIn(name, handler, tls) { this.standIns.push(await startStandIn(name, this.sides, handler, tls)); }
  // Changes both data folders in the same way, as another program or an older version would have left them.
  files(work) { this.sides.forEach(side => work(side.dir, side)); }
  sql(text) {
    this.sides.forEach(side => {
      const db = new DatabaseSync(path.join(side.dir, 'trade-order-system.sqlite'));
      try { db.exec(typeof text === 'function' ? text(side) : text); } finally { db.close(); }
    });
  }
  async start(options) { await this.freshSecond(); await this.each(side => side.start(options)); }
  async startAnother(label, portOf) {
    const [a, b] = await this.each(side => side.startAnother(portOf?.(side)));
    if (this.show) this.show(`${label}\n    ${a}`);
    this.compare(label, a, b);
  }
  async stop(signal) {
    const [a, b] = await this.each(side => side.stop(signal));
    this.compare(`exit after ${signal || 'SIGTERM'}`, String(a), String(b));
  }
  async restart(options = {}) { await this.stop(options.signal); if (options.between) await options.between(); await this.start(options); }
  // The last of a server's own work may still be on its way (a table it makes right after the start): what differs is
  // looked at again for a second before it counts.
  async snapshot(label) {
    let [a, b] = this.sides.map(dumpFolder);
    for (let tries = 0; tries < 5 && a.join('\n') !== b.join('\n'); tries++) {
      await sleep(200);
      [a, b] = this.sides.map(dumpFolder);
    }
    const counts = line => !this.noBackups || !/^\/data\/(?:backups\/|backup-meta\.json)/.test(line);
    this.compareLines(`files after ${label}`, a.filter(counts), b.filter(counts));
    return a;
  }
  finish() {
    const printed = this.sides.map(side => withoutNodeWarning(side.normalize(side.output)));
    this.compare('printed', ...printed);
    const [a, b] = this.sides.map(side => side.outbound);
    a.forEach((call, index) => this.compare(`outbound call ${index + 1}`, call, b[index] ?? '(missing)'));
    b.slice(a.length).forEach(call => this.compare('outbound call only by B', '(missing)', call));
  }
  async close() {
    await this.each(side => side.stop('SIGKILL').catch(() => {}));
    this.standIns.forEach(stop => stop());
  }
}

// bins: the program of side A and of side B, '' for Node. Returns { differences, steps, ms }; hit collects the routes asked.
// partial: the program of side B is not finished. Node opens both folders once before the comparison (importing and upgrading
// old data comes last), and what B does not answer yet is counted in `skipped` instead of compared.
async function runScenario(scenario, { bins = ['', ''], hit = new Set(), keep = false, show = null, partial = false } = {}) {
  // The real path: on a Mac the temporary folder is behind a link, and some answers name the one, some the other.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'server-diff-')));
  const started = Date.now();
  const pair = new Pair({ scenario, bins, root, hit, show, partial });
  const tidyUp = () => { if (!keep) fs.rmSync(root, { recursive:true, force:true }); };
  const interrupted = signal => {
    pair.sides.forEach(side => side.child?.kill('SIGKILL'));
    tidyUp();
    process.exitCode = 1;
    // The last one to tidy up ends the program.
    if (!process.listenerCount(signal)) process.exit();
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, interrupted);
  try {
    if (scenario.prepare) await scenario.prepare(pair);
    if (scenario.seed) pair.files(scenario.seed);
    if (partial) {
      const [, second] = pair.sides;
      second.bin = '';
      await pair.start();
      await pair.stop();
      pair.sides.forEach(side => { side.output = ''; });
      second.bin = bins[1];
    }
    await pair.start();
    try { await scenario.run(pair); } catch (error) {
      // Reading in an answer that is not there, nothing else: a server that hangs or ends is a difference.
      if (!pair.skipped || !(error instanceof TypeError) || error.code) throw error;
      pair.brokeOff = `${error.message} after ${pair.steps} steps: it needs an answer that was skipped`;
    }
    await pair.stop();
    await pair.snapshot('the end');
    pair.finish();
  } catch (error) {
    pair.differences.push(`the script broke off: ${error.stack || error}`);
  } finally {
    await pair.close();
    tidyUp();
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupted);
  }
  return { differences:pair.differences, steps:pair.steps, skipped:pair.skipped, brokeOff:pair.brokeOff || '', ms:Date.now() - started, ...(keep ? { root } : {}) };
}

// The routes server.js answers, read from its code: 'GET /api/data', …
function serverRoutes() {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'mac-app', 'server.js'), 'utf8');
  const routes = new Set();
  for (const [, method, route] of source.matchAll(/req\.method === '(GET|POST)' && url\.pathname === '([^']+)'/g)) routes.add(`${method} ${route}`);
  // The costs and tasks routes sit in two tables, all of them POST.
  for (const [, table] of source.matchAll(/const \w+Route = \{([^}]+)\}\[url\.pathname\]/g)) for (const [, route] of table.matchAll(/'(\/api\/[^']+)':/g)) routes.add(`POST ${route}`);
  return [...routes].sort();
}

module.exports = { runScenario, certificates, serverRoutes, createNormalizer, localStamp, token, nonce, sleep };
