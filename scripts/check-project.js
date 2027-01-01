#!/usr/bin/env node
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { serverDir, serverFiles } = require('./helpers/server-files');

const root = path.resolve(__dirname, '..');
const required = [
  'VERSION',
  'trade-order-system.html',
  'trade-order-data.json',
  '.env.example',
  'package.json',
  'mac-app/server.js',
  'mac-app/build-native-mac-app.sh',
  'mac-app/native/Package.swift',
  'mac-app/native/Sources/TradeOrderSystemCore/RuntimePolicy.swift',
  'mac-app/native/Sources/TradeOrderSystemNative/main.swift',
  'mac-app/native/Sources/TradeOrderSystemCoreTests/main.swift',
  'scripts/check-release.js',
  'scripts/test-tracking-api.js',
  'scripts/test-sqlite-storage.js',
  'scripts/test-server-security.js',
  'scripts/test-feishu-order-notification.js',
  'scripts/test-feishu-order-ui.js'
];

for (const file of required) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) throw new Error(`Missing required file: ${file}`);
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-order-check-'));
try {
  const html = fs.readFileSync(path.join(root, 'trade-order-system.html'), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n');
  const tempScript = path.join(tempDir, 'trade-order-system-check.js');
  fs.writeFileSync(tempScript, scripts);
  execFileSync(process.execPath, ['--check', tempScript], { stdio: 'inherit' });
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

// The main script of the page is one long file by choice; "// #region Name" lines are its table of
// contents (grep -n '^// #region' trade-order-system.html). They have to pair up and carry a name.
{
  const html = fs.readFileSync(path.join(root, 'trade-order-system.html'), 'utf8');
  let open = '';
  let count = 0;
  html.split('\n').forEach((line, index) => {
    if (!/^\/\/ #(end)?region\b/.test(line)) return;
    const where = `trade-order-system.html:${index + 1}`;
    if (line === '// #endregion') {
      assert.ok(open, `${where}: #endregion without a #region before it`);
      open = '';
      return;
    }
    const name = /^\/\/ #region (\S.*)$/.exec(line)?.[1];
    assert.ok(name, `${where}: write "// #region Name" or "// #endregion"`);
    assert.ok(!open, `${where}: "${name}" starts before "${open}" was closed with // #endregion`);
    open = name;
    count += 1;
  });
  assert.ok(!open, `trade-order-system.html: region "${open}" is never closed`);
  assert.ok(count >= 20, 'the main script lost its section markers (// #region)');
}

// The app ships every .js directly in mac-app/, and nothing the server loads lives anywhere else:
// a module outside that folder would work from a checkout and fail in the packaged app.
{
  const buildScript = fs.readFileSync(path.join(root, 'mac-app', 'build-native-mac-app.sh'), 'utf8');
  assert.ok(buildScript.includes('for module in "$ROOT"/mac-app/*.js; do'), 'build-native-mac-app.sh no longer copies every mac-app/*.js into the app');
  for (const file of serverFiles()) {
    execFileSync(process.execPath, ['--check', path.join(serverDir, file)], { stdio: 'inherit' });
    const source = fs.readFileSync(path.join(serverDir, file), 'utf8');
    for (const match of source.matchAll(/require\((['"])(\.[^'"]*)\1\)/g)) {
      assert.match(match[2], /^\.\/[\w-]+(?:\.js)?$/, `mac-app/${file} loads ${match[2]}, which is outside mac-app/ and not in the app`);
      assert.ok(serverFiles().includes(`${path.basename(match[2], '.js')}.js`), `mac-app/${file} loads ${match[2]}, which does not exist`);
    }
  }
}

const expectedVersion = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
assert.match(expectedVersion, /^\d+\.\d+$/, 'VERSION must use major.minor format');
assert.equal(require(path.join(root, 'package.json')).version, `${expectedVersion}.0`, 'package.json version differs from VERSION');
const html = fs.readFileSync(path.join(root, 'trade-order-system.html'), 'utf8');
const symbolIds = [...html.matchAll(/<symbol\s+id="([^"]+)"/g)].map(match => match[1]);
assert.equal(symbolIds.length, new Set(symbolIds).size, 'SVG symbol ids must be unique');
assert.match(html, new RegExp(`class="app-version"[^>]*>V${escapeRegExp(expectedVersion)}<`), 'visible HTML version differs from VERSION');

// 每个没有兜底值的 var(--x) 都要有定义：用了未定义的变量，整条样式规则失效（全局搜索的选中高亮就这样丢过）。
const definedCssVars = new Set([
  ...[...html.matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]),
  ...[...html.matchAll(/setProperty\(\s*['"](--[\w-]+)['"]/g)].map(match => match[1])
]);
const undefinedCssVars = [...new Set([...html.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)].map(match => match[1]).filter(name => !definedCssVars.has(name)))];
assert.deepEqual(undefinedCssVars, [], `CSS variables used without a definition: ${undefinedCssVars.join(', ')}`);

const secretPatterns = [
  /API Key\s+[A-Za-z0-9_-]{12,}/i,
  /API Secret\s+[A-Za-z0-9_-]{12,}/i,
  /secret:\s*['"][A-Za-z0-9_-]{12,}['"]/i,
  /client_secret\s*[:=]\s*['"][A-Za-z0-9_-]{12,}['"]/i
];
// The repository is public, so every text file Git tracks is scanned, tests and fixtures included. Outside a Git
// checkout (a packaging environment) only the files that ship are scanned.
for (const file of secretScanFiles()) {
  const bytes = fs.readFileSync(path.join(root, file));
  if (bytes.includes(0)) continue;
  const text = bytes.toString('utf8');
  for (const pattern of secretPatterns) {
    if (pattern.test(text)) throw new Error(`Possible real secret found in ${file}`);
  }
}

// The WhatsApp extension runs this third-party bundle inside the owner's logged-in WhatsApp tab, and a
// 500 KB minified file cannot be reviewed in a diff: it must stay the exact file SOURCE.json names.
const waVendor = 'chrome-extension/whatsapp-sync/vendor';
const waSource = JSON.parse(fs.readFileSync(path.join(root, waVendor, 'SOURCE.json'), 'utf8'));
assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(root, waVendor, 'wppconnect-wa.js'))).digest('hex'), waSource.javascriptSha256,
  `${waVendor}/wppconnect-wa.js differs from the build SOURCE.json names`);
// WA-JS reads window.WPPConfig once at load; the script that turns its telemetry off must come first.
const waManifest = JSON.parse(fs.readFileSync(path.join(root, 'chrome-extension/whatsapp-sync/manifest.json'), 'utf8'));
const waMainScripts = waManifest.content_scripts.find(entry => entry.world === 'MAIN').js;
assert.ok(waMainScripts.indexOf('wa-config.js') === 0 && waMainScripts.includes('vendor/wppconnect-wa.js'), 'wa-config.js must load before WA-JS');

// 界面上的字照 docs/glossary.md：换掉的旧叫法不许再出现在页面、服务端和 Mac 外壳的文字里（注释不查）。
const wordingProblems = require('./helpers/wording-check').checkWording(root);
assert.deepEqual(wordingProblems, [], `旧叫法（见 docs/glossary.md）：\n${wordingProblems.join('\n')}`);

// INDEX.md 是每次开工先读的目录：里面的路径都要在 Git 里，根目录的文件夹都要写到，行数不能超。
const indexProblems = require('./helpers/index-check').checkIndex(root);
assert.deepEqual(indexProblems, [], `INDEX.md 要改：\n${indexProblems.join('\n')}`);

// A method of the Swift host that macOS calls on another thread ends the app, and the compiler says nothing.
const threadProblems = require('./helpers/native-threads-check').checkNativeThreads(root);
assert.deepEqual(threadProblems, [], `这样写会让软件闪退（见 scripts/helpers/native-threads-check.js）：\n${threadProblems.join('\n')}`);

// The backend exists twice until the port to Rust is finished: a ported file and its Rust twin change together.
const portedProblems = require('./rust-ported').portedProblems();
assert.deepEqual(portedProblems, [], portedProblems.join('\n'));

// Notes waiting for the next release must be short enough for the update dialog; a bad one would
// otherwise only fail on main, in the release workflow.
const noteProblems = require('./prepare-release').checkPendingNotes(root);
assert.deepEqual(noteProblems, [], `release-notes/next: ${noteProblems.join('; ')}`);

console.log('Project check passed.');

function secretScanFiles() {
  let tracked;
  try {
    tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean);
  } catch (_) {
    return ['trade-order-system.html', ...serverFiles().map(name => `mac-app/${name}`), 'scripts/test-tracking-api.js', '.env.example'];
  }
  const skipped = file => file === 'package-lock.json'
    || file.startsWith('chrome-extension/whatsapp-sync/vendor/')
    || /\.(png|jpe?g|gif|webp|avif|heic|ico|icns|pdf|woff2?|ttf|otf|zip|dmg|sqlite)$/i.test(file);
  return tracked.filter(file => !skipped(file) && fs.existsSync(path.join(root, file)));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
