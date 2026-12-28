#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { serverDir, serverFiles } = require('./helpers/server-files');

const root = path.resolve(__dirname, '..');
const appArg = process.argv.indexOf('--app');
const app = path.resolve(appArg >= 0 ? process.argv[appArg + 1] : path.join(root, 'mac-app', 'TradeOrderSystem.app'));
const resources = path.join(app, 'Contents', 'Resources');
const plist = path.join(app, 'Contents', 'Info.plist');
const executable = path.join(app, 'Contents', 'MacOS', 'TradeOrderSystem');
const expectedVersion = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();

for (const file of [
  app,
  plist,
  executable,
  path.join(resources, 'node-runtime'),
  path.join(resources, 'ots-server'),
  path.join(resources, 'server.js'),
  path.join(resources, 'trade-order-system.html'),
  path.join(resources, 'trade-order-data.json')
]) {
  assert(fs.existsSync(file), `Missing release artifact: ${file}`);
}

const architectures = file => execFileSync('/usr/bin/lipo', ['-archs', file], { encoding:'utf8' }).trim();
assert.equal(architectures(path.join(resources, 'ots-server')), architectures(executable), 'the backend is built for the same Mac as the app');
for (const file of serverFiles()) assertFilesEqual(path.join(serverDir, file), path.join(resources, file));
assert(!fs.existsSync(path.join(resources, 'feishu-settings.json')), 'Private Feishu deployment configuration must not be bundled');
assertFilesEqual(path.join(root, 'trade-order-system.html'), path.join(resources, 'trade-order-system.html'));
assertFilesEqual(path.join(root, 'trade-order-data.json'), path.join(resources, 'trade-order-data.json'));

const plistVersion = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', plist], { encoding: 'utf8' }).trim();
const buildVersion = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleVersion', plist], { encoding: 'utf8' }).trim();
assert.equal(plistVersion, expectedVersion, 'Info.plist app version differs from VERSION');
const [expectedMajor, expectedMinor] = expectedVersion.split('.').map(Number);
assert.equal(buildVersion, String(expectedMajor * 10000 + expectedMinor), 'Info.plist build version differs from VERSION (major * 10000 + minor)');
const feishuSettingsVersion = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :OTSFeishuSettingsVersion', plist], { encoding:'utf8' }).trim();
assert.equal(feishuSettingsVersion, '1', 'App must retain external Feishu configuration support');

// The in-app updater copies these files from the running app when the digests match (small updates rely on it).
const sha256 = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const carryOver = JSON.parse(execFileSync('/usr/bin/plutil', ['-extract', 'OTSCarryOver', 'json', '-o', '-', plist], { encoding:'utf8' }));
assert.deepEqual(Object.keys(carryOver).sort(), ['Contents/Resources/AppIcon.icns', 'Contents/Resources/node-runtime'], 'Info.plist OTSCarryOver lists the files the small update leaves out');
for (const [file, digest] of Object.entries(carryOver)) assert.equal(digest, sha256(path.join(app, file)), `Info.plist OTSCarryOver must match ${file}`);
const nodeRuntimeDigest = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :OTSNodeRuntimeSHA256', plist], { encoding:'utf8' }).trim();
assert.equal(nodeRuntimeDigest, carryOver['Contents/Resources/node-runtime'], 'Info.plist names one digest for node-runtime');
assertFilesEqual(path.join(root, 'mac-app', 'AppIcon.icns'), path.join(resources, 'AppIcon.icns'));

const packageVersion = require(path.join(root, 'package.json')).version;
assert.equal(packageVersion, `${expectedVersion}.0`, 'package.json version differs from VERSION');

const html = fs.readFileSync(path.join(root, 'trade-order-system.html'), 'utf8');
assert.match(html, new RegExp(`class="app-version"[^>]*>V${escapeRegExp(expectedVersion)}<`), 'visible HTML version differs from VERSION');
assert.match(html, /function\s+flushPendingSave\s*\(/, 'HTML is missing flushPendingSave()');

const server = fs.readFileSync(path.join(root, 'mac-app', 'server.js'), 'utf8');
for (const required of ['TRADE_APP_PORT', 'TRADE_API_TOKEN', 'TRADE_INSTANCE_NONCE', 'instanceNonce']) {
  assert(server.includes(required), `server.js is missing runtime contract: ${required}`);
}

execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { stdio: 'inherit' });
console.log(`Release check passed: ${app} (V${expectedVersion}).`);

function assertFilesEqual(source, bundled) {
  const sourceData = fs.readFileSync(source);
  const bundledData = fs.readFileSync(bundled);
  assert(sourceData.equals(bundledData), `Bundled file differs from source: ${path.relative(root, bundled)}`);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
