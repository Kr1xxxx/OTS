#!/usr/bin/env node
// While the backend exists twice (server-rs/PORTING.md), a change to a file of mac-app/ that is already ported has to be
// made in the Rust server as well. server-rs/ported.json holds each ported file with its Rust twin and the hash of the
// version that was ported; `npm run check` fails when a file is another one by now.
//
//   node scripts/rust-ported.js            what changed since it was ported
//   node scripts/rust-ported.js --write    after both are changed: takes the files as they are now
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const ledger = path.join(root, 'server-rs', 'ported.json');
const hashOf = file => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'mac-app', file))).digest('hex');

function portedProblems() {
  return Object.entries(JSON.parse(fs.readFileSync(ledger, 'utf8'))).filter(([file, { sha256 }]) => hashOf(file) !== sha256)
    .map(([file, { rust }]) => `mac-app/${file} changed after it was ported: change server-rs/src/${rust} the same way, compare with scripts/server-diff.js, then run node scripts/rust-ported.js --write`);
}

if (require.main === module) {
  if (process.argv.includes('--write')) {
    const list = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    for (const [file, entry] of Object.entries(list)) entry.sha256 = hashOf(file);
    fs.writeFileSync(ledger, `${JSON.stringify(list, null, 2)}\n`);
  }
  const problems = portedProblems();
  console.log(problems.join('\n') || 'Every ported file is the one that was ported.');
  process.exitCode = problems.length ? 1 : 0;
}

module.exports = { portedProblems };
