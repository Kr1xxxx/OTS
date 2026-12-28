// What scripts/rust-modules-diff.js asks: for each function of server-rs/examples/modules.rs the same function in Node
// (`run`), arguments worth asking every time (`fixed`), and a maker of random ones.
const fs = require('node:fs');
const os = require('node:os');
const { posix, join } = require('node:path');
const { parseBackupName } = require('../../mac-app/backup-names');
const { bounded, decimal, addMonths, validDate } = require('../../mac-app/store-fields');
const { createAppSettings, aiSettingLimits, trackingSettingLimits, piSettingLimits, assertSettingFields, assertAutoRunTimes, maskSecret } = require('../../mac-app/app-settings');
const { readFeishuSettings } = require('../../mac-app/feishu-settings');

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

const cases = {
  json:{ run:source => JSON.stringify(parse(source)), make:random => [jsonText(random)],
    fixed:['', ' ', 'NaN', 'undefined', 'Infinity', '[object Object]', '-', '-x', '-1', '-0', '0', '00', '1.', '1.x', '1e', '1e+', '.5', '+1', '"', '"\\', '"\\u', '"\\u12G4"', '"\\ud83d"', '"\\ud83d\\ude00"', '"\\ude00\\ud83d"', '"\ud83d\\ude00"', 't', 'tru', 'trux', 'tru1', 'tru"', 'nulL', '{', '{a', '{"a"', '{"a":', '{"a":1', '{"a":1,', '{"a":1,}', '{"a" 1}', '{,}', '[', '[,', '[1', '[1,', '[1,]', '[1 2]', ']', '1 2', '1,', '{} x', '\ufeff{}', '\n\n  x', 'x'.repeat(30), `${'1,'.repeat(20)}`, `[${'1,'.repeat(20)}x${',1'.repeat(20)}]`, `["${'中'.repeat(15)}"x`, 'x😀'.repeat(8), '1e400', '-1e400', '1e-400', '123456789012345678901234567890', '0.1e1', '{"a":1,"a":2,"1":0,"a":3}', '"\x7f\x80\u2028"'].map(source => [source]) },
  jsonPretty:{ run:source => JSON.stringify(parse(source), null, 2), make:random => [jsonText(random)], fixed:[['[]'], ['{}'], ['{"a":[],"b":{},"c":[[1]]}']] },
  jsonDepth:{ run:source => depthOf(parse(source)), make:random => [jsonText(random)], fixed:[['1'], ['[]'], ['[[],[[]]]'], ['{"a":[{}]}']] },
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
