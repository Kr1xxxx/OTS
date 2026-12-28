// Starts the local server for a test. Every test that needs the real server goes through here, so the whole suite can run
// against either backend: mac-app/server.js on this Node (the default), or the program OTS_SERVER_BIN points at
// (the Rust backend, server-rs/).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { serverDir, copyServerFiles } = require('./server-files');

const serverBin = process.env.OTS_SERVER_BIN ? path.resolve(process.env.OTS_SERVER_BIN) : '';
const renameFault = path.join(__dirname, 'rename-fault.js');

// { command, args } that start the server whose files are in `dir`.
// The program gets the word server.js as an argument it ignores: the instance lock tells a server from another process
// with the same pid by that word in the command line, and every version of the app has to recognise the holder.
// `bin` names the program ('' = Node); left out, it is what OTS_SERVER_BIN says.
function serverCommand({ dir = '', nodeArgs = [], bin = serverBin } = {}) {
  if (bin) return { command:dir ? path.join(dir, path.basename(bin)) : bin, args:['server.js'] };
  return { command:process.execPath, args:[...nodeArgs, path.join(dir || serverDir, 'server.js')] };
}

// options are those of child_process.spawn. `fault` breaks one step of a restore (see rename-fault.js).
function spawnServer(options = {}, { dir = '', fault = '', bin = serverBin } = {}) {
  const { command, args } = serverCommand({ dir, bin, nodeArgs:fault ? ['--require', renameFault] : [] });
  return spawn(command, args, fault ? { ...options, env:{ ...(options.env || process.env), OTS_TEST_RENAME_FAULT:fault } } : options);
}

// Puts a second copy of the server into `dir`, as an app bundle holds it.
function installServer(dir) {
  if (serverBin) fs.copyFileSync(serverBin, path.join(dir, path.basename(serverBin)));
  else copyServerFiles(dir);
}

// One request to the program Chrome starts for the WhatsApp extension (a length, then JSON, both ways); returns its answer.
function askWhatsAppHost(action, payload = {}, { env = process.env, timeout = 10000, bin = serverBin } = {}) {
  const bytes = Buffer.from(JSON.stringify({ action, payload }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  const [command, args] = bin ? [bin, ['whatsapp-host']] : [process.execPath, [path.join(serverDir, 'whatsapp-native-host.js')]];
  const result = spawnSync(command, args, { env, input:Buffer.concat([length, bytes]), timeout });
  assert.equal(result.status, 0, String(result.stderr));
  assert.equal(result.stdout.readUInt32LE(0), result.stdout.length - 4, 'the answer carries its own length');
  return JSON.parse(result.stdout.subarray(4));
}

module.exports = { serverBin, serverCommand, spawnServer, installServer, askWhatsAppHost };
