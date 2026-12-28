// What scripts/rust-modules-diff.js asks: for each function of server-rs/examples/modules.rs the same function in Node
// (`run`), arguments worth asking every time (`fixed`), and a maker of random ones.
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const { posix, join } = require('node:path');
const { parseBackupName, backupsToRotate } = require('../../mac-app/backup-names');
const { fillCustomerIds, customerRenamesById } = require('../../mac-app/customer-ids');
const { payloadCounts, diffStateData } = require('../../mac-app/state-diff');
const { replacedOriginalUrls } = require('../../mac-app/attachment-cleanup');
const { httpError } = require('../../mac-app/http-error');
const { bounded, decimal, addMonths, validDate } = require('../../mac-app/store-fields');
const { createAppSettings, aiSettingLimits, trackingSettingLimits, piSettingLimits, assertSettingFields, assertAutoRunTimes, maskSecret } = require('../../mac-app/app-settings');
const { readFeishuSettings } = require('../../mac-app/feishu-settings');
const { parseEcbHistoricalRates } = require('../../mac-app/ecb-rates');
const { parseBocUsdBuyRate, parseIcbcUsdBuyRate, normalizePublishedAt, decodeHtml } = require('../../mac-app/usd-cny-rate');
const { parseBocTryBuyRate, parseEcbTryCnyRate } = require('../../mac-app/try-cny-rate');
const { aiChatEndpoint, createAiChat } = require('../../mac-app/ai-chat');
const { orderPayload, isDemoOrder } = require('../../mac-app/laicai-sync');

// A module with functions it keeps to itself.
function insides(name, names) {
  const file = join(__dirname, '..', '..', 'mac-app', `${name}.js`);
  const inner = new Module(file, module);
  inner.filename = file;
  inner.paths = [];
  inner._compile(`${fs.readFileSync(file, 'utf8')}\nmodule.exports = { ${names.join(', ')} };`, file);
  return inner.exports;
}
const { cleanTracking, detectCarrier, standardLogisticsStatus, logisticsStatusFromDhl, logisticsStatusFromFedEx, dhlTrackingEvents, fedexTrackingEvents, trackingFailure } = insides('carrier-tracking',
  ['cleanTracking', 'detectCarrier', 'standardLogisticsStatus', 'logisticsStatusFromDhl', 'logisticsStatusFromFedEx', 'dhlTrackingEvents', 'fedexTrackingEvents', 'trackingFailure']);
const { escapeLarkMarkdown, orderNotificationAmount, parseLarkCliResult, classifyLarkFailure } = insides('feishu-notify', ['escapeLarkMarkdown', 'orderNotificationAmount', 'parseLarkCliResult', 'classifyLarkFailure']);

// Functions of server.js, which starts a server when it is required.
const { normalizeDataPayload, safeFilePart, attachmentTargetFromUrl, safeExportName } = (() => {
  const source = fs.readFileSync(join(__dirname, '..', '..', 'mac-app', 'server.js'), 'utf8');
  const names = ['stripUnsafeAttachmentLinks', 'normalizeDataPayload', 'safeFilePart', 'attachmentTargetFromUrl', 'safeExportName'];
  const parts = [/^const unsafeAttachmentLinkPattern = .*$/m, ...names.map(name => new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'))].map(pattern => source.match(pattern)[0]);
  return new Function('httpError', 'path', 'orderBuckets', 'attachmentsDir', 'port', `${parts.join('\n')}\nreturn { ${names.join(', ')} };`)(httpError, posix, ['orders', 'trashOrders', 'deletedOrders'], '/data/attachments', 1);
})();

function randomNumbers(seed) {
  let state = seed >>> 0 || 1;
  const next = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 4294967296; };
  const below = limit => Math.floor(next() * limit);
  return { next, below, pick:list => list[below(list.length)] };
}

// Characters that JavaScript and Rust treat differently somewhere: halves of pairs, odd spaces, casing, composed letters.
const letters = ['a', 'B', '7', '0', '-', '.', ' ', '\t', '\n', '\r', '\0', '"', '\\', '/', '%', '&', '<', ',', ':', '{', '[', '中', '文', 'é', 'e\u0301', 'İ', 'ß', 'Σ', 'ς', 'ﬁ', '\u00a0', '\u0085', '\u2028', '\u3000', '\ufeff', '\ufffd', '\uffff', '\ue000', '😀', '👨‍👩‍👧', '\ud83d', '\ude00', '\udbff', '\udc00'];
const text = (random, most = 12) => Array.from({ length:random.below(most + 1) }, () => random.pick(letters)).join('');

const doubles = new DataView(new ArrayBuffer(8));
const number = random => {
  switch (random.below(6)) {
    case 0: return random.below(2000) - 1000;
    case 1: return (random.below(2e6) - 1e6) / random.pick([2, 4, 8, 10, 100, 1000]);
    case 2: return random.next() * 10 ** (random.below(50) - 25);
    case 3: return random.pick([0, -0, 1e21, 1e-7, 123456789012345680000, 5e-324, 1.7976931348623157e308, 9007199254740992, 4294967295, 0.1 + 0.2]);
    default:
      doubles.setUint32(0, random.below(4294967296));
      doubles.setUint32(4, random.below(4294967296));
      return Number.isFinite(doubles.getFloat64(0)) ? doubles.getFloat64(0) : 1;
  }
};
const key = random => random.pick(['a', 'b', '1', '10', '2', '01', '-1', '1.5', '4294967294', '4294967295', '4294967296', '', '__proto__', '中', text(random, 3)]);
const value = (random, depth = 0) => {
  switch (random.below(depth > 3 ? 5 : 8)) {
    case 0: return null;
    case 1: return random.below(2) === 1;
    case 2: return number(random);
    case 3: case 4: return text(random);
    case 5: return Array.from({ length:random.below(4) }, () => value(random, depth + 1));
    default: return Object.fromEntries(Array.from({ length:random.below(5) }, () => [key(random), value(random, depth + 1)]));
  }
};
// JSON text with other spacing, numbers written other ways and keys that come twice; or with one character changed.
const jsonText = random => {
  let source = JSON.stringify(value(random), null, random.pick([0, 0, 1, '\t', '\r\n ', '\r']))
    .replace(/[0-9]+(?=[,}\]])/g, digits => random.pick([digits, digits, `${digits}.0`, `${digits}e2`, `${digits}.50E-1`, `-${digits}`]));
  if (random.below(3) === 0) source = source.replace('{"', `{${JSON.stringify(key(random))}:1,"`);
  if (random.below(3) > 0) return source;
  const at = random.below(source.length + 1);
  return source.slice(0, at) + random.pick(['', '', '"', '\\', '\\u12', '\\x', ',', ':', '}', ']', '{', '[', '0', '01', '-', '-a', '1.', '1e', '1e+', 'nul', 'tru', 'x', '中', '\n', '\x01', '😀', '\ud83d']) + source.slice(at + random.below(3));
};
const parse = source => JSON.parse(source);
const depthOf = item => item && typeof item === 'object' ? 1 + Math.max(0, ...Object.values(item).map(depthOf)) : 0;
const moment = random => Math.floor((random.next() * 60 + 1995 - 1970) * 365.2425 * 86400000);
const near = [];
for (const year of [1999, 2026, 2027]) for (const [month, day] of [[3, 14], [3, 28], [3, 29], [10, 25], [10, 31], [11, 1], [4, 5], [10, 4]]) for (const hour of [0, 1, 2, 3, 4, 23]) near.push([year, month, day, hour, 30, 0]);
const pathText = random => Array.from({ length:random.below(8) }, () => random.pick(['/', '/', '//', '.', '..', '...', 'a', 'b.c', '.d', 'e.', '中'])).join('');
const backupName = random => {
  const digits = length => Array.from({ length }, () => random.below(10)).join('');
  const day = random.pick([digits(8), `20${digits(2)}${random.pick(['01', '12', '13', '00'])}${random.pick(['01', '28', '31', '32'])}`, digits(7)]);
  return `${random.pick(['', '', '', 'x'])}trade-order-data-${day}-${digits(6)}${random.pick(['', '-abc123', '-ABC123', '-12345'])}${random.pick(['', '-before-import', '-before-lunch', '-before-'])}${random.pick(['', '-2', '-10', '-'])}${random.pick(['.sqlite', '.sqlite', '.json', '.sqlite\n', '.sqlite.partial'])}`;
};

const two = (random, most) => String(random.below(most)).padStart(2, '0');
const dayText = random => random.pick([`${1998 + random.below(105)}-${two(random, 14)}-${two(random, 33)}`, `2026-0${1 + random.below(9)}-${28 + random.below(4)}`, `${text(random, 2)}2026-01-01${text(random, 1)}`]);
const timeText = random => `${dayText(random)}T${two(random, 26)}:${two(random, 62)}:${two(random, 62)}.${random.below(1000)}${random.pick(['Z', 'Z', 'Z', '', '+01:00'])}`;
const amountText = random => `${random.pick(['', '', ' ', '-', '+', '\u3000'])}${random.pick(['12', '0', '007', '1e3', '0x1F', '5', '', '３'])}${random.pick(['', '.5', '.', '.50 ', ',5'])}${random.pick(['', '', '\n', 'x'])}`;

// One settings file with this text, read by the module that owns it.
let folder = '';
const readSettings = (file, read) => source => {
  if (!folder) {
    folder = fs.mkdtempSync(join(os.tmpdir(), 'rust-modules-'));
    fs.mkdirSync(join(folder, 'secrets'));
    process.once('exit', () => fs.rmSync(folder, { recursive:true, force:true }));
  }
  fs.writeFileSync(join(folder, file), source.toWellFormed());
  return read(createAppSettings({ supportDir:folder, secretsDir:join(folder, 'secrets'), ensureStorage() {} }), join(folder, file));
};
// A settings file with some of these fields, each right, odd or missing; now and then not JSON at all.
const settingsText = fields => random => {
  if (random.below(12) === 0) return [jsonText(random)];
  const entries = Object.entries(fields).filter(() => random.below(4)).map(([name, usual]) => [name, random.below(3) ? random.pick(usual) : random.pick([value(random, 3), text(random), number(random), random.below(2000), 'x'.repeat(random.below(700))])]);
  return [JSON.stringify(Object.fromEntries(entries))];
};
const limited = limits => ({ run:source => { assertSettingFields(parse(source), limits); return true; }, make:random => [JSON.stringify(Object.fromEntries(Object.entries(limits).filter(() => random.below(9) === 0).map(([name, most]) => [name, random.pick([value(random, 3), 'x'.repeat(Math.max(0, most - 1 + random.below(3))), number(random)])])))] });

// Pieces in any order, now and then with one character changed.
const pieces = (random, list, most = 8) => {
  const joined = Array.from({ length:random.below(most + 1) }, () => random.pick(list)).join('');
  if (random.below(5)) return joined;
  const at = random.below(joined.length + 1);
  return joined.slice(0, at) + random.pick(letters) + joined.slice(at + random.below(2));
};
const wellFormed = item => typeof item === 'string' ? item.toWellFormed() : Array.isArray(item) ? item.map(wellFormed) : item;
const some = (random, most, make) => Array.from({ length:random.below(most + 1) }, () => make());
// An object with some of these fields, each one of its values or anything at all, except for the `sure` ones: where Node
// stumbles over a list that is none, or over a hole in it, the Rust server reads on.
const having = (random, fields, sure = []) => Object.fromEntries(Object.entries(fields).filter(() => random.below(4)).map(([name, values]) => {
  const own = typeof values === 'function' ? values() : random.pick(values);
  return [name, random.below(12) || sure.includes(name) ? own : value(random, 2)];
}));
const price = random => random.pick(['710.23', '665.25', '7.1', '20.5', '0.5', '15.01', '', '--', '1,000', ' 700.005 ', String(number(random))]);
const bocPage = random => {
  const columns = ['货币名称', '现汇买入价', '现钞买入价', '现汇卖出价', '发布日期', '发布时间'].filter(() => random.below(9)).sort(() => random.next() - 0.5);
  const cell = content => `<${random.pick(['td', 'TD class="x"', 'th'])}>${random.pick(['', ' ', '&nbsp;', '<b>', '&NBSP;\n', '&#160;'])}${content}${random.pick(['', ' ', '</b>'])}</${random.pick(['td', 'td', 'TD', 'th'])}>`;
  const row = cells => `<tr${random.pick(['', ' class="odd"'])}>${cells.join(random.pick(['', '\n']))}</tr>`;
  const line = name => row(columns.filter(() => random.below(30)).map(column => cell(column === '货币名称' ? name : column.startsWith('发布日') ? random.pick(['2026.11.16', '2026/1/5', '2026年1月5日', '2026-11-16 10:30:00', 'x']) : column === '发布时间' ? random.pick(['10:30:00', '9:05', '']) : price(random))));
  return [row(['<th>x</th>']), row(columns.map(cell)), ...['美元', '土耳其里拉', '欧元', '美元'].filter(() => random.below(5)).map(line)].join('\n');
};
const cube = random => pieces(random, ["<Cube time='2026-11-16'>", '<Cube time="2026-11-17">', "<Cube  time='2026-1-1'>", "<Cube currency='USD' rate='1.0861'/>", "<Cube currency='CNY' rate='7.71'/>", '<Cube currency="CNY" rate="7.7100" />', "<Cube currency='TRY' rate='47.9'/>", "<Cube currency='TRY' rate='4..7'/>", "<Cube currency='TRY' rate='0'/>",
  "<Cube currency='JPY' rate='160'/>", "<Cube currency='GBP' rate='.86'/>", '</Cube>', '</Cube>', '\n'], 16);
const words = ['Delivered', 'delivered', ' to be ', 'not ', 'Delivery', ' failed', 'attempt', 'exception', 'Out for delivery', 'In transit', 'Arrived at ', 'facility', 'Held', 'Hold at location', 'customs', ' delay', '已签收', '未', '签收', '运输中', '派送', '失败', '退回', 'Returned', 'Picked up', 'Label created', 'ready for pickup', 'Info received', ' ', ' - ', '.', 'İ', '海关', '滞留'];
const carrierTime = random => random.pick(['2026-11-01T08:00:00', '2026-11-01T08:00:00Z', '2026-11-01T08:00:00+05:30', '2026-11-01', '2026-11-01 08:00', '2026-02-30T08:00:00', '20261101', 'soon, and in more than sixteen letters', '', 0, null, 1793520000000]);
const place = random => having(random, { city:['MEMPHIS', '', ' x '], stateOrProvinceCode:['TN', ''], countryName:['United States', ''], countryCode:['US', ''], addressLocality:['LEIPZIG - DE', ''] });
const larkWords = ['missing scope', 'permission denied', '权限', 'bot is not in the chat', 'chat not found', '群不存在', 'profile', ' "X" ', 'not found', 'unknown', '不存在', 'access_token', 'credential', 'token expired', 'unauthorized', 'rate limit', 'too many requests', '频率', 'dial tcp', 'network', 'i/o timeout', 'connection refused', 'boom', ' '];
const orderText = random => random.pick(['x', ' 1 Road ', '', 'a\nb', '2026-11-05 x', '2026-1-5', null, 5, 0, 1.5, '12.5', 'x1', undefined, true]);
// Orders and customers as the state holds them, with few ids and names, so that the same ones meet again.
const customerNames = ['Alice', 'Bob', 'Zoë', '10', '2', '', 'null', 'undefined', '__proto__', 'constructor'];
const customerId = random => random.pick(['cust-1', 'cust-2', 'cust-3', 'cust-alice', 'short', 'bad id!', '', 5, null, 'x'.repeat(64), 'x'.repeat(65)]);
const profiles = random => Object.fromEntries(some(random, 6, () => [random.pick(customerNames), random.below(9) ? having(random, { id:[customerId(random)], phone:['1', '2'], note:['', 'n'] }) : random.pick([null, 5, 'x', [1]])]));
const link = random => random.pick(['/attachments/o1/a.png', '/attachments/o1/b.png', '/attachments/o1/c.webp', 'https://example.com/a', 'javascript:alert(1)', ' \n JavaScript\t:x', 'java\nscript:x', 'data:text/html,x', 'data:image/png;base64,AA', 'DATA : image/jpeg,AA', 'data:image/svg+xml,x', 'file:///etc', 'vbscript:x', 'profile:x', '发票', '', 5, null]);
const pictures = random => having(random, { id:['o1', 'o2', 1, '1', null], attachments:() => (random.below(9) ? some(random, 4, () => (random.below(9) ? having(random, {
  name:['a', 'a', 'b', '', 5], time:['10:00', '10:00', '11:00', ''], fileUrl:[link(random)], thumbUrl:[link(random)], link:[link(random)], compressed:[true, true, false, 'true', 0], optimized:[true, false] }, ['name', 'time', 'fileUrl']) : random.pick([null, 'x', 5]))) : 'x') }, ['id', 'attachments']);
const stateOrder = random => (random.below(12) ? { ...pictures(random), ...having(random, { num:['K1', 'K2', '', 7], client:[random.pick(customerNames), 0, null, ['Bob']], customerId:[customerId(random)], note:['x'], payments:[[], [{ legacy:true }], [{ amount:1 }], 'x'], feishuNotification:[{ status:'sent' }] }, ['client']) } : random.pick([null, 5, 'x', [1]]));
const stateData = random => having(random, { orders:() => some(random, 5, () => stateOrder(random)), trashOrders:() => some(random, 3, () => stateOrder(random)), deletedOrders:() => some(random, 2, () => stateOrder(random)), customers:() => (random.below(9) ? profiles(random) : random.pick([null, [], 'x'])), trackingLookups:[[], [{ id:'l' }], 'x'], 5:['x'] }, ['orders', 'customers']);

const cases = {
  ecbHistory:{ run:parseEcbHistoricalRates, make:random => [cube(random)] },
  bocUsd:{ run:parseBocUsdBuyRate, make:random => [bocPage(random)] },
  bocTry:{ run:parseBocTryBuyRate, make:random => [bocPage(random)] },
  icbcUsd:{ run:item => { try { return parseIcbcUsdBuyRate(item); } catch (error) { throw new Error(error.message.toWellFormed()); } }, make:random => [random.below(9) ? JSON.stringify(having(random, { data:() => some(random, 3, () => having(random, { currencyENName:['USD', 'usd', 'EUR'], foreignBuy:[price(random), number(random), 700.12], publishDate:['2026-11-16'], publishTime:['09:53:59', ''] })) })) : text(random)] },
  ecbTry:{ run:parseEcbTryCnyRate, make:random => [cube(random)] },
  publishedAt:{ run:normalizePublishedAt, make:random => [pieces(random, ['2026', '11', '1', '.', '-', '/', '年', '月', '日', ' ', '10:30', '9:05:01', ':', '3'], 10)] },
  decodeHtml:{ run:bytes => decodeHtml(Buffer.from(bytes)), make:random => [[...Buffer.from(random.pick(['', '\ufeff', '<meta charset="gbk">', '<META CHARSET = GB2312>', "<meta charset='utf-8'>", '<meta charset=windows-1252>', '<meta charset=none>', '<meta charset=utf-16le>', '<meta charset=replacement>'])), ...some(random, 12, () => random.below(256))]],
    fixed:[[[...Buffer.from('<meta charset=gb2312>'), 0xc3, 0xc0, 0xd4, 0xaa, 0x80, 0x81, 0x30, 0x81, 0x30]]] },
  cleanTracking:{ run:cleanTracking, make:random => [pieces(random, ['DHL', 'dhl:', 'Fed Ex', '#', '单号', '1000000001', '1Z999AA1', ' ', '-', 'ups', 'x'], 5)] },
  detectCarrier:{ run:number => detectCarrier(cleanTracking(number)), make:random => [`${random.pick(['', '1Z', 'JD', 'T', 'GM'])}${String(random.next()).slice(2, 2 + random.below(24))}`] },
  standardStatus:{ run:standardLogisticsStatus, make:random => [pieces(random, words, 4)] },
  dhl:{ run:shipment => [logisticsStatusFromDhl(shipment), dhlTrackingEvents(shipment)], make:random => [having(random, {
    status:() => having(random, { statusCode:['transit', 'delivered', 'failure', 'pre-transit', 'unknown', ''], status:[pieces(random, words, 3)], description:[pieces(random, words, 3)] }),
    events:() => some(random, 5, () => having(random, { timestamp:[carrierTime(random)], description:[pieces(random, words, 2)], status:['x', ''], statusCode:['transit'], location:() => ({ address:place(random) }) }, ['timestamp']))
  }, ['events'])] },
  fedex:{ run:track => [logisticsStatusFromFedEx(track), fedexTrackingEvents(track)], make:random => [having(random, {
    latestStatusDetail:() => having(random, { code:['OD', 'DL', 'IT', 'PU', 'SE', 'ZZ', ''], derivedCode:['IT', 'DL'], statusByLocale:[pieces(random, words, 3)], description:[pieces(random, words, 3)], scanLocation:() => place(random) }),
    dateAndTimes:() => some(random, 4, () => having(random, { type:['ACTUAL_PICKUP', 'ESTIMATED_DELIVERY', 'SHIP', 'ODD_type', ''], dateTime:[carrierTime(random)], description:['d', ''] }, ['type', 'dateTime'])),
    scanEvents:() => some(random, 4, () => having(random, { date:[carrierTime(random)], eventDescription:[pieces(random, words, 2)], exceptionDescription:['late', ''], derivedStatus:['x', ''], scanLocation:() => place(random) }, ['date']))
  }, ['dateAndTimes', 'scanEvents'])] },
  carrierTrouble:{ run:(carrier, message, status, retryAfter, timeout) => {
    const error = Object.assign(new Error(message), { ...(status === null ? {} : { statusCode:status }), ...(retryAfter === null ? {} : { retryAfter }), ...(timeout ? { code:'ETIMEDOUT' } : {}) });
    const failure = trackingFailure(carrier, error);
    return [failure.code, failure.message, failure.retryAfter ?? null];
  }, make:random => [random.pick(['DHL', 'FedEx']), pieces(random, ['HTTP 404', 'HTTP 429: ', 'HTTP 500 ', 'HTTP 40', 'connect ECONNREFUSED 127.0.0.1', 'socket hang up', 'request timeout', ' {"a":1}', '[x', 'odd', 'x'.repeat(90)], 3).toWellFormed(), random.pick([null, null, 400, 401, 403, 404, 429, 500, 503]), random.pick([null, null, 0, 59, 130.5]), false] },
  aiEndpoint:{ run:url => aiChatEndpoint(url).toWellFormed(), make:random => [pieces(random, ['https://ai.example.com', '/v1', '/', '/chat/completions', ' '], 5)] },
  // The body of the request: what depends on the address of the provider cannot be asked through a stand-in.
  aiRequest:{ run:(settings, body) => {
    let sent;
    createAiChat({ readAiSettings:() => ({ enabled:'是', ...settings }), readAiApiKey:() => 'made-up', requestJsonResponse:(url, options) => { sent = options.body; return new Promise(() => {}); } }).queryAiChat(body).catch(() => {});
    return sent.toWellFormed();
  }, make:random => [
    { provider:random.pick(['zhipu', 'custom', 'openrouter']), baseUrl:random.pick(['https://api.deepseek.com', 'https://API.deepseek.com:443/v1', 'https://openrouter.ai/api/v1', 'https://ai.example.com/v1', 'https://api.deepseek.com.example.com']), model:random.pick(['deepseek/deepseek-v4.1-flash', 'deepseek-flash', ' m ']) },
    having(random, { testOnly:[true, false, 'x', 0], temperature:[0.3, '0.5', 'x', '', null, [1]], messages:[some(random, 4, () => having(random, { role:['user', '', 5, null], content:[text(random), '', 5, null, ['a', null]], name:[text(random)], 7:['x'] })), 'x', { length:1 }] }, ['messages'])
  ] },
  // What goes out as bytes: half a surrogate pair becomes U+FFFD on the way, in Node as well. Whole characters go in,
  // because two halves around a control character meet when Node takes it out, while Rust has replaced them by then.
  escapeMarkdown:{ run:item => escapeLarkMarkdown(item).toWellFormed(), make:random => [random.below(9) ? pieces(random, ['\n', '\n', '\r\n', '\r', '# ', '###', '- ', '+ ', '1. ', '12) ', '---', '= =', ' ', '\t', '*x*', '_', '`', '[a](b)', '<b>', '~', '|', '\\', '\u202e', '\u0007', '\u3000', '中', 'word'], 14).toWellFormed() : wellFormed(value(random))] },
  messageAmount:{ run:order => orderNotificationAmount(order).toWellFormed(), make:random => [having(random, { currency:['USD', ' eur ', '', 'cny'], amount:[number(random), random.below(1e9) / 1000, String(random.below(1e7) / 1000), 1.005, 999999.995, -0.004, '', 'x', 1e21] })], fixed:[[{ amount:0.005 }], [{ amount:-0 }], [{ amount:0.015 }], [{ amount:99.995 }], [{ amount:1e21 }], [{ amount:123456789012345680000 }], [{ amount:'1399415312334895.2' }], [{ amount:'-2237723932341608.2' }]] },
  larkResult:{ run:parseLarkCliResult, make:random => [pieces(random, ['{"ok":true}', '{"ok":false,"error":{"code":1}}', '\n', '\n', 'log line', '[1]', '{', '}', ' ', '{"a":{\n"b":1}}'], 6).toWellFormed()] },
  larkFailure:{ run:(result, raw) => classifyLarkFailure(result, raw), make:random => [random.below(4) ? having(random, { code:[0, 230002, '99991672'], error:() => having(random, { code:[99991672, 230002, 99991663, 99991400, '10014', 5, 0], type:['permission', 'Authentication', 'network', 'rate_limit', 'x'], subtype:['missing_scope', ''], message:[pieces(random, larkWords, 3)], hint:[pieces(random, larkWords, 2)], missing_scopes:[['im:resource'], [], 'x'] }) }) : null, pieces(random, larkWords, 3)], fixed:[[null, 'rate😀limit'], [null, 'rate-limit'], [null, 'ratelimit']] },
  orderPayload:{ run:orderPayload, make:random => [having(random, {
    id:['s1', 'o14'], num:[' S1 ', 5], client:['Alice', ''], stage:['quote', 'production', 'done', 'sample', ''], isDraft:[true, false, 'true'], currency:['USD', ''], amount:[orderText(random), number(random)], paidAmount:[orderText(random)], createdAt:[orderText(random), '2026-11-05'], date:['2026-11-05', ''], due:[orderText(random)], note:[orderText(random)], paymentChannel:[orderText(random)],
    orderDetail:['a\nb', ['a', null, 5], ''], urgentOrder:[true, false], email:[orderText(random)], address:[orderText(random)], trackingNumber:[orderText(random)], carrier:['DHL'], tracking:['1000000001'],
    items:() => some(random, 3, () => (random.below(8) ? having(random, { name:[orderText(random)], spec:[orderText(random)], qty:[orderText(random)], unit:['盒'], price:[orderText(random)] }) : null)),
    shipments:() => some(random, 3, () => (random.below(8) ? having(random, { trackingNumber:[orderText(random)], carrier:['DHL', ''], shippedAt:[orderText(random), '2026-11-05'], date:['2026-11-05'] }) : null)),
    attachments:() => some(random, 3, () => (random.below(8) ? having(random, { name:['a.png', ''], fileUrl:['/attachments/o1/a.png', ''] }) : null))
  }), having(random, { client:['Alice'], company:['Example Co.', ''], contact:['A'], country:['US', ' '], email:[orderText(random)], phone:[orderText(random)], address:[orderText(random)], emails:[['a@example.com', ''], []], phones:[['1', 2], []], addresses:[['x']], id:['cust-1'] })] },
  isDemoOrder:{ run:isDemoOrder, make:random => [{ id:random.pick(['o1', 'o14', 'o144', 'demo-', 'demo-x', ' o2 ', 'xo1', 'o', 5, null, 'demo-\n']) }] },
  fillIds:{ run:data => {
    let number = 0;
    const counts = fillCustomerIds(data, { newId:() => `cust-${number += 1}` });
    return [counts.profiles, counts.orders, data];
  }, make:random => [stateData(random)] },
  renames:{ run:customerRenamesById, make:random => [profiles(random), profiles(random)] },
  diffStates:{ run:(current, next) => [payloadCounts(current), diffStateData(current, next)], make:random => {
    const state = () => normalizeDataPayload((data => ({ ...data, orders:Array.isArray(data.orders) ? data.orders : [] }))(stateData(random))).data;
    const current = state();
    // Mostly the same data with something changed: of two unrelated ones nothing is unchanged.
    const next = random.below(4) ? structuredClone(current) : state();
    for (let times = random.below(4); times > 0; times -= 1) {
      const order = random.pick(next.orders.length ? next.orders : [{}]);
      if (order && typeof order === 'object' && !Array.isArray(order)) order[random.pick(['note', 'customerId', 'feishuNotification', 'payments', 'num', 'id'])] = random.pick(['x', '', 5, [], [{ legacy:true }], [{ legacy:true }, { amount:1 }], [null]]);
    }
    return [current, next];
  }, fixed:[[{ orders:Array.from({ length:10 }, (_, index) => ({ id:`o${index}`, num:index % 2 ? `K${index}` : '' })), trashOrders:[], deletedOrders:[], customers:Object.fromEntries(Array.from({ length:10 }, (_, index) => [`C${index}`, {}])), trackingLookups:[] }, { orders:[], trashOrders:[], deletedOrders:[], customers:{}, trackingLookups:[] }]] },
  toRotate:{ run:(names, now, tag) => backupsToRotate(names, { now, tag }), make:random => {
    const now = moment(random);
    const step = random.pick([1, 5, 9, 12, 24, 60, 24 * 7]) * 3600000;
    return [Array.from({ length:random.below(90) }, (_, index) => {
      if (!random.below(12)) return backupName(random);
      const at = new Date(now - index * step - random.below(3600000));
      const two = number => String(number).padStart(2, '0');
      return `trade-order-data-${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}${random.pick(['', '', '-abcdef', '-123456'])}${random.pick(['', '', '', '-before-change', '-before-restore'])}${random.pick(['', '', '-2'])}.${random.pick(['sqlite', 'sqlite', 'sqlite', 'json'])}`;
    }), now, random.pick(['', 'abcdef', '123456'])];
  } },
  replacedOriginals:{ run:(current, backup) => [...replacedOriginalUrls(current, backup)], make:random => [some(random, 4, () => pictures(random)), some(random, 4, () => pictures(random))] },
  normalizeState:{ run:raw => normalizeDataPayload(raw).data, make:random => [random.below(9) ? random.pick([() => stateData(random), () => having(random, { data:() => stateData(random), app:['x', '', 5], version:[1], exportedAt:[''] }, ['data'])])() : value(random)] },
  safeFilePart:{ run:item => safeFilePart(item), make:random => [random.below(4) ? pieces(random, ['图片', 'a', 'B', '.', '..', '-', '_', ' ', 'é', 'ﬁ', '①', '½', 'Ａ', '㎏', '한', 'x'.repeat(40), '😀', '\ud83d', '/', '…'], 8) : text(random)], fixed:[['.'], ['...'], ['-.-'], ['\u2026'], [`${'a'.repeat(79)}-b`]] },
  attachmentTarget:{ run:url => { try { return attachmentTargetFromUrl(url); } catch (_) { return 'refused'; } }, make:random => [pieces(random, ['/attachments/', '/attachments/', 'o1/', 'a.png', '..', '/', '/', '%2e%2e', '%2F', '%5c', '\\', '%', '%zz', '%E4%B8%AD', '中', '?q=/attachments/x', '#h', ' ', '\t', '\n', 'http://example.com', 'https:', '//', '@', ':', 'javascript:', '😀', '\ud83d', '%00', '.', '[', ']', '|', '"', "'", '`', '{', '^'], 7)], fixed:[['///attachments/o1/a.png'], ['////x/attachments/o1/a.png'], ['/\\\t/x/attachments/a.png'], ['///']] },
  safeExportName:{ run:name => safeExportName(name), make:random => [`${random.below(4) ? pieces(random, ['订单', 'a', '.', '..', '/', '\\', ' ', ':', '\u202e', '\u200f', '\u2066', '\0', '\n', '*', '|', '中'.repeat(60), '\ufeff', '\u3000'], 7) : text(random)}${random.pick(['.csv', '.JSON', '.txt', '.xlsx', '.xls', '', '.csv ', '.csv/', '.csv\n'])}`.toWellFormed()] },
  // Nothing above U+00FF: there Node 22.23 takes the low byte for the character and 22.24 passes over it.
  fromBase64:{ run:item => [...Buffer.from(item, 'base64')], make:random => [pieces(random, ['QUJD', 'QQ==', 'QUI=', 'Q', '=', '-_', '+/', ' ', '\n', '!', 'é', 'AAAA', 'ÿ'], 6).replace(/[^\0-\u00ff]/g, '')] },
  relative:{ run:(a, b) => posix.relative(`/${a}`, `/${b}`), make:random => [pathText(random), pathText(random)] },
  json:{ run:source => JSON.stringify(parse(source)), make:random => [jsonText(random)],
    fixed:['', ' ', 'NaN', 'undefined', 'Infinity', '[object Object]', '-', '-x', '-1', '-0', '0', '00', '1.', '1.x', '1e', '1e+', '.5', '+1', '"', '"\\', '"\\u', '"\\u12G4"', '"\\ud83d"', '"\\ud83d\\ude00"', '"\\ude00\\ud83d"', '"\ud83d\\ude00"', 't', 'tru', 'trux', 'tru1', 'tru"', 'nulL', '{', '{a', '{"a"', '{"a":', '{"a":1', '{"a":1,', '{"a":1,}', '{"a" 1}', '{,}', '[', '[,', '[1', '[1,', '[1,]', '[1 2]', ']', '1 2', '1,', '{} x', '\ufeff{}', '\n\n  x', 'x'.repeat(30), `${'1,'.repeat(20)}`, `[${'1,'.repeat(20)}x${',1'.repeat(20)}]`, `["${'中'.repeat(15)}"x`, 'x😀'.repeat(8), '1e400', '-1e400', '1e-400', '123456789012345678901234567890', '0.1e1', '{"a":1,"a":2,"1":0,"a":3}', '"\x7f\x80\u2028"'].map(source => [source]) },
  jsonPretty:{ run:source => JSON.stringify(parse(source), null, 2), make:random => [jsonText(random)], fixed:[['[]'], ['{}'], ['{"a":[],"b":{},"c":[[1]]}']] },
  jsonDepth:{ run:source => depthOf(parse(source)), make:random => [jsonText(random)], fixed:[['1'], ['[]'], ['[[],[[]]]'], ['{"a":[{}]}'], ['{"a":[[[]]],"b":[],"a":1}']] },
  numberToString:{ run:String, make:random => [number(random)] },
  toFixed:{ run:(x, digits) => x.toFixed(digits), make:random => [number(random), random.below(7)], fixed:[[0.125, 2], [2.5, 0], [-2.5, 0], [1.005, 2], [-0.4, 0], [0.5, 0], [1.5, 0], [8.345, 2], [1e21, 2], [-1.45, 1], [10.235, 2]] },
  round:{ run:Math.round, make:random => [number(random)], fixed:[[-2.5], [2.5], [0.49999999999999994], [-0.2], [4503599627370495.5], [9007199254740991]] },
  toNumber:{ run:item => String(Number(item)), make:random => [random.pick([() => value(random), () => text(random, 4), () => String(number(random)), () => ` ${number(random)}\u00a0`])()],
    fixed:['', ' ', '12.5 ', '0x1F', '0X1f', '0b11', '0o17', '0x', '0xg', '-0x10', '1e3', '1E+3', '1e', '.5', '5.', '.', '+5', '--5', '1_000', '1,200', '５', 'Infinity', '-Infinity', '+Infinity', 'infinity', 'inf', 'nan', '1 2', '\u0085 1', '\ufeff1', '1n', [7], [], [[8]], [1, 2], {}, true, null, ['']].map(item => [item]) },
  toString:{ run:String, make:random => [value(random, 2)], fixed:[[[null, [1, [null]], {}]]] },
  truthy:{ run:Boolean, make:random => [value(random)] },
  length:{ run:item => item.length, make:random => [text(random)] },
  slice:{ run:(item, start, end) => item.slice(start, end), make:random => [text(random), random.below(12) - 5, random.below(16) - 5] },
  trim:{ run:item => item.trim(), make:random => [text(random)], fixed:Array.from({ length:0x3100 }, (_, code) => [`${String.fromCharCode(code)}x${String.fromCharCode(code)}`]) },
  lower:{ run:item => item.toLowerCase(), make:random => [text(random)], fixed:[['ΑΣ'], ['ΑΣ Σ'], ['İ'], ['A\ud83dΣ']] },
  upper:{ run:item => item.toUpperCase(), make:random => [text(random)], fixed:[['ß'], ['ﬁ'], ['ŉ']] },
  utf8:{ run:item => Buffer.from(item).toString(), make:random => [text(random)] },
  concat:{ run:(a, b) => a + b, make:random => [text(random, 4), text(random, 4)], fixed:[['\ud83d', '\ude00'], ['\ude00', '\ud83d'], ['a\ud83d', '\ude00\ud83d']] },
  sort:{ run:(...items) => items.sort(), make:random => Array.from({ length:6 }, () => text(random, 3)) },
  encode:{ run:item => encodeURIComponent(item), make:random => [text(random).toWellFormed()], fixed:[[Array.from({ length:128 }, (_, code) => String.fromCharCode(code)).join('')]] },
  decode:{ run:item => decodeURIComponent(item), make:random => [random.below(2) ? encodeURIComponent(text(random).toWellFormed()).slice(0, random.below(40)) : text(random).toWellFormed()], fixed:[['%'], ['%2'], ['%zz'], ['%C0%80'], ['%ED%A0%80'], ['%F4%90%80%80'], ['a%00b'], ['%e4%b8%ad']] },
  iso:{ run:ms => new Date(ms).toISOString(), make:random => [random.below(3) ? moment(random) : Math.floor((random.next() - 0.5) * 1.7e16)], fixed:[[0], [-1], [951782400000], [253402300799999], [253402300800000], [-62198755200000]] },
  localFields:{ run:ms => { const at = new Date(ms); return [at.getFullYear(), at.getMonth() + 1, at.getDate(), at.getHours(), at.getMinutes(), at.getSeconds(), at.getDay()]; }, make:random => [moment(random)] },
  localTime:{ run:(year, month, ...rest) => new Date(year, month - 1, ...rest).getTime(), fixed:near, make:random => [1995 + random.below(60), random.below(16), random.below(35), random.below(24), random.below(60), random.below(60)] },
  normalize:{ run:posix.normalize, make:random => [pathText(random)] },
  join:{ run:(a, b) => posix.join(a, b), make:random => [pathText(random), pathText(random)] },
  resolve:{ run:(base, item) => posix.resolve(`/${base}`, item), make:random => [pathText(random), pathText(random)] },
  dirname:{ run:item => posix.dirname(item), make:random => [pathText(random)] },
  basename:{ run:item => posix.basename(item), make:random => [pathText(random)] },
  extname:{ run:item => posix.extname(item), make:random => [pathText(random)] },
  backupName:{ run:name => { const found = parseBackupName(name); return found && [found.at, found.tag, found.reason]; }, make:random => [backupName(random)], fixed:[['trade-order-data-00260630-113000.sqlite']] },
  parseInt:{ run:item => String(parseInt(item, 10)), make:random => [random.pick([text(random, 5), amountText(random), String(number(random))])], fixed:[['12px'], ['-5'], ['+7'], [' \ufeff8'], ['0x10'], ['1e3'], [''], ['-'], ['9'.repeat(30)]] },
  bounded:{ run:(item, most, required) => bounded(item, '名称', most, required), make:random => [random.pick([text(random), value(random)]), 1 + random.below(12), random.below(2) === 1], fixed:[['\x07', 20, true], ['\x7fa\x9f', 20, true], [' ab ', 2, true], ['', 2, false], [null, 2, false]] },
  decimal:{ run:item => String(decimal(item)), make:random => [random.pick([amountText(random), number(random), value(random)])] },
  addMonths:{ run:(date, months, anchor) => addMonths(date, months, anchor || undefined), make:random => [`${2000 + random.below(101)}-${String(1 + random.below(12)).padStart(2, '0')}-${String(1 + random.below(28)).padStart(2, '0')}`, random.below(400) - 100, random.pick([0, 0, 28, 29, 30, 31])], fixed:[['2024-01-31', 1, 0], ['2023-12-31', 2, 0], ['2024-02-29', 12, 0]] },
  validDate:{ run:item => validDate(item), make:random => [dayText(random)], fixed:[['2024-02-29'], ['2100-02-29'], ['2100-12-31'], ['2101-01-01'], ['1999-12-31'], ['2026-01-01\n']] },
  storedTime:{ run:item => { const at = Date.parse(item); return Number.isFinite(at) && new Date(at).toISOString() === item && item.length === 24; }, make:random => [timeText(random)] },
  aiFields:limited(aiSettingLimits), trackingFields:limited(trackingSettingLimits), piFields:limited(piSettingLimits),
  runTimes:{ run:item => { assertAutoRunTimes(item); return true; }, make:random => [random.below(8) ? Array.from({ length:random.below(8) }, () => random.pick(['09:00', '9:00', ' 23:59 ', '24:00', '9:60', '09:0', '', '９:00', text(random, 2)])).join(random.pick([',', '，'])) : value(random)] },
  maskSecret:{ run:item => maskSecret(item), make:random => [random.pick([text(random), value(random)])] },
  aiSettings:{ run:readSettings('ai-settings.json', settings => settings.readAiSettings()), make:settingsText({ enabled:['是', '否'], provider:['zhipu', 'custom'], baseUrl:['https://ai.example.com/v1//', '/'], model:[' m '], lastTestAt:[''], lastTestStatus:['ok', 5] }), fixed:[['null'], ['5'], ['[]'], ['"x"'], ['']] },
  trackingSettings:{ run:readSettings('tracking-settings.json', settings => settings.readTrackingSettings()), make:settingsText({ dhlApiEnabled:['是', '否'], dhlApiKey:[' made-up '], fedexApiEnabled:['是'], fedexApiKey:['x'], fedexApiSecret:['x'], fedexEnv:['prod', 'test'], autoDhlUpdate:['否', '是'], autoRunTimes:['9:00'], lastStatus:['ok'], lastAutoOkCount:[3, '4', ' 5 ', 'x'], lastAutoFailCount:[0, [7]], more:[1] }), fixed:[['null'], ['5'], ['[1]'], ['"x"'], ['']] },
  piSettings:{ run:readSettings('pi-settings.json', settings => settings.readPiSettings()), make:settingsText({ companyName:[' Example Co. '], address:['Line 1\nLine 2'], phone:[5], validDays:['', '7', 7.9, '0x10', 999, 1000, null, [8], true], terms:['t'], logo:['data:image/png;base64,iVBORw0KGgo=', 'data:image/png;base64,=', 'data:image/svg+xml;base64,AA'] }), fixed:[['null'], ['5'], ['[]'], ['"x"'], ['']] },
  feishuSettings:{ run:readSettings('feishu-settings.json', (settings, file) => readFeishuSettings(file)), make:settingsText({ profile:['BOT 1', '-x', ' BOT ', 'OTS_BOT_CONFIGURE'], chatId:['oc_madeup1', 'oc_', ' oc_a1 ', 'oc_CONFIGURE'], chatName:['群', ''], cliPath:['/usr/local/bin/lark-cli', 'lark-cli', ''] }), fixed:[['null'], ['5'], ['[]'], [''], ['\ufeff{}'], ['{“a”:1}'], [`"${'x'.repeat(16384)}"`]] }
};

module.exports = { randomNumbers, cases };
