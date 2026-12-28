// Preloaded into the Node server by helpers/start-server.js: makes one rename of a restore fail, or kills the server right
// after it, to show that the data survives. The Rust backend reads the same variable itself.
//
// OTS_TEST_RENAME_FAULT = fail:installed | kill:displaced | kill:installed | kill:committed
// - displaced: the current database was moved aside;
// - installed: the backup's copy took its place (fail: throws instead of renaming, once);
// - committed: the restore was marked as done.
const fs = require('node:fs');
const path = require('node:path');

const [action, point] = String(process.env.OTS_TEST_RENAME_FAULT || '').split(':');
const rename = fs.renameSync;
let armed = true;

function pointOf(from, to) {
  if (path.basename(from) === 'trade-order-system.sqlite' && to.includes('.replaced-')) return 'displaced';
  if (path.basename(from).startsWith('.restore-') && path.basename(to) === 'trade-order-system.sqlite') return 'installed';
  if (path.basename(to) === 'restore-committed.json') return 'committed';
  return '';
}

fs.renameSync = (from, to) => {
  const hit = armed && pointOf(from, to) === point;
  if (hit && action === 'fail') {
    armed = false;
    throw new Error('simulated staging rename failure');
  }
  const result = rename(from, to);
  if (hit && action === 'kill') process.kill(process.pid, 'SIGKILL');
  return result;
};
