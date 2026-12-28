#!/usr/bin/env node
// Calls single functions of the Rust server and of the Node server with the same arguments and compares the answers.
//
//   cargo build --release --examples --manifest-path server-rs/Cargo.toml
//   node scripts/rust-modules-diff.js [--seed N] [--random N] [name …]
//
// scripts/server-diff.js compares two whole servers through HTTP; this one reaches the corners inside one function that no
// request gets to: limits, messages, broken input. The list below names each function and the arguments it is asked with,
// the fixed ones first and then random ones from a seed.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomNumbers, cases } = require('./helpers/rust-modules-cases');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at < 0 ? fallback : Number(args.splice(at, 2)[1]);
};
const seed = option('--seed', 1);
if (!(seed > 0)) throw new Error('--seed needs a number');
const count = option('--random', 2000);
const program = process.env.OTS_RUST_MODULES || path.join(__dirname, '..', 'server-rs', 'target', 'release', 'examples', 'modules');

const random = randomNumbers(seed);
const calls = [];
for (const [name, { run, fixed = [], make }] of Object.entries(cases)) {
  if (args.length && !args.includes(name)) continue;
  const list = [...fixed];
  if (make) for (let index = 0; index < count; index += 1) list.push(make(random));
  for (const input of list) calls.push({ name, input, run });
}

const input = calls.map(({ name, input: values }) => JSON.stringify([name, ...values])).join('\n');
const result = spawnSync(program, [], { input, maxBuffer:1 << 30, encoding:'utf8' });
if (result.status !== 0) {
  console.error(result.error?.message || result.stderr);
  process.exit(2);
}
const answers = result.stdout.trimEnd().split('\n');
const failures = Object.create(null);
calls.forEach(({ name, input: values, run }, index) => {
  let expected;
  try { expected = { value:run(...values) }; } catch (error) { expected = { error:error.message }; }
  // Through JSON.stringify once more, so that -0 and 0 or undefined and null do not count as a difference here.
  const [mine, theirs] = [JSON.stringify(expected), answers[index]];
  if (mine === theirs) return;
  // A long answer is shown from a little before the place where the two part.
  let at = 0;
  while (at < mine.length && mine[at] === theirs?.[at]) at += 1;
  const part = text => `${at > 200 ? '…' : ''}${String(text).slice(at > 200 ? at - 80 : 0).slice(0, 300)}`;
  (failures[name] ||= []).push(`  ${JSON.stringify(values).slice(0, 2000)}\n    Node ${part(mine)}\n    Rust ${part(theirs)}`);
});
for (const [name, list] of Object.entries(failures)) console.log(`${name}: ${list.length} different\n${list.slice(0, 5).join('\n')}`);
const names = new Set(calls.map(call => call.name));
console.log(`${calls.length} calls of ${names.size} functions (seed ${seed}), ${Object.values(failures).flat().length} different`);
process.exitCode = Object.keys(failures).length ? 1 : 0;
