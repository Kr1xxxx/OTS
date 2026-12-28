#!/usr/bin/env node
// Compares two servers: the same requests to both, on two copies of one data folder, and every difference is printed.
//   OTS_SERVER_BIN=server-rs/target/release/ots-server node scripts/server-diff.js      mac-app/server.js against that program
//   node scripts/server-diff.js                                                         server.js against itself: has to find nothing
// Options: names of scenarios to run (default: all, --list shows them), --random N [--seed S] for N random steps,
// --only-random to leave the fixed ones out, --keep to leave the data folders behind, --self to compare the program with itself,
// --partial while the program is still being written: what it answers with 501 is skipped and counted,
// --show to print what the first server answered to every step (for writing a scenario).
process.env.TZ ||= 'Asia/Shanghai';
const { runScenario, serverRoutes } = require('./helpers/server-diff');
const { scenarios, randomScenario } = require('./helpers/server-diff-scenarios');
const { serverBin } = require('./helpers/start-server');

async function main() {
  const args = process.argv.slice(2);
  const take = name => { const at = args.indexOf(name); return at < 0 ? '' : args.splice(at, 2)[1]; };
  const flag = name => { const at = args.indexOf(name); if (at >= 0) args.splice(at, 1); return at >= 0; };
  if (flag('--list')) return scenarios.forEach(item => console.log(`${item.name.padEnd(20)} ${item.about}`));
  const [steps, seed, keep, onlyRandom, self, show, partial] = [Number(take('--random')), Number(take('--seed') || 1), flag('--keep'), flag('--only-random'), flag('--self'), flag('--show'), flag('--partial')];
  const unknown = args.filter(name => !scenarios.some(item => item.name === name));
  if (unknown.length) throw new Error(`no scenario called ${unknown.join(', ')}`);
  const chosen = [...(onlyRandom ? [] : scenarios.filter(item => !args.length || args.includes(item.name))), ...(steps ? [randomScenario({ steps, seed })] : [])];
  if (partial && !serverBin) throw new Error('--partial needs OTS_SERVER_BIN, the program that is not finished');
  const bins = [self ? serverBin : '', serverBin];
  const hit = new Set();
  let failed = 0;
  // Four at a time: each one mostly waits, for its servers and for the next full second before a backup.
  const queue = [...chosen];
  const work = async () => { for (let item = queue.shift(); item; item = queue.shift()) {
    const result = await runScenario(item, { bins, hit, keep, partial, show:show ? text => console.log(`  ${text}`) : null });
    failed += result.differences.length;
    console.log(`${result.differences.length ? 'DIFFERENT' : 'same     '} ${item.name} (${result.steps} steps, ${partial ? `${result.skipped} not ported, ` : ''}${(result.ms / 1000).toFixed(1)} s${keep ? `, ${result.root}` : ''})`);
    if (result.brokeOff) console.log(`  stopped early: ${result.brokeOff}`);
    result.differences.forEach(text => console.log(`  ${text}`));
  } };
  await Promise.all(Array.from({ length:4 }, work));
  // On a Mac the routes that would open a window are left alone (see the scenario called backups).
  const missing = args.length || onlyRandom || partial || process.platform === 'darwin' ? [] : serverRoutes().filter(route => !hit.has(route));
  missing.forEach(route => console.log(`never asked: ${route}`));
  console.log(failed ? `${failed} differences` : 'no differences');
  process.exitCode = failed || missing.length ? 1 : 0;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
