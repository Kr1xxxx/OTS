// Temporary, not for main: runs the first part of test-detail-drawer-draft-ui (up to the step that timed out on macOS on
// 2026-12-25) again and again, several copies at a time, each in its own process and browser as in a normal run.
// The first round (1428 runs on macOS) had no failure, but one run took 53.7 s instead of 9 s. So this round looks at runs
// that stand still: every Playwright call is logged with its time, and when a run says nothing for 8 s its browser's
// processes are sampled, to see what they wait for.
// Usage: node scripts/tmp-stress.js <copies> <minutes>
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const copies = Number(process.argv[2] || 3);
const minutes = Number(process.argv[3] || 5);
const quietMs = 8000;
const source = fs.readFileSync(path.join(__dirname, 'test-detail-drawer-draft-ui.js'), 'utf8');
const from = source.indexOf('    // ===== 06 P1-1');
const to = source.indexOf('  } finally {', from);
if (from < 0 || to < 0) throw new Error('markers not found');
const cut = path.join(__dirname, 'tmp-first-part.js');
fs.writeFileSync(cut, `${source.slice(0, from)}    assert.deepEqual(errors, []);\n${source.slice(to)}`);
const preload = ['stable-evaluate', 'settled-click', 'timeout-report'].flatMap(name => ['--require', path.join(__dirname, 'helpers', `${name}.js`)]);
const until = Date.now() + minutes * 60000;
const clock = ms => new Date(ms).toISOString().slice(11, 23);
const running = new Map();
const times = [];
let runs = 0;
let bad = 0;
let standstills = 0;

// Never the synchronous kind: while it waits, nobody reads the other runs' output, and a full pipe stops them.
const ask = (command, args, timeout = 40000) => new Promise(resolve => execFile(command, args, { timeout, maxBuffer:64 * 1024 * 1024 },
  (error, out) => resolve(error ? `${out || ''}(${String(error.message).split('\n')[0]})` : out)));
async function family(pid) {
  const rows = (await ask('ps', ['-Ao', 'pid=,ppid=,pcpu=,stat=,time=,command='])).split('\n')
    .map(line => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line)).filter(Boolean)
    .map(([, id, parent, cpu, stat, time, command]) => ({ id:Number(id), parent:Number(parent), cpu, stat, time, command,
      kind:/--type=(\S+)/.exec(command)?.[1] || path.basename(command.split(' ')[0]), service:/--utility-sub-type=(\S+)/.exec(command)?.[1] || '' }));
  const found = [];
  const walk = id => rows.filter(row => row.parent === id).forEach(row => { found.push(row); walk(row.id); });
  walk(pid);
  return found;
}
// Out of `sample`: the main thread's stack, and the innermost frame of every other thread.
function stacks(text) {
  const lines = text.split('\n').map(line => line.slice(0, 200));
  const end = lines.findIndex(line => /^Total number in stack/.test(line));
  const starts = lines.map((line, index) => (/^\s{2,6}\d+ Thread_/.test(line) ? index : -1)).filter(index => index >= 0);
  if (!starts.length) return lines.slice(0, 40).join('\n');
  const threads = starts.map((start, index) => lines.slice(start, starts[index + 1] || (end > start ? end : start + 200)));
  const main = threads.find(thread => /main-thread|Cr\w*Main/.test(thread[0])) || threads[0];
  const shown = main.length > 170 ? [...main.slice(0, 12), '      ...', ...main.slice(-155)] : main;
  const rest = threads.filter(thread => thread !== main).map(thread => `    ${thread[0].trim()} -> ${thread.filter(line => line.trim()).at(-1).replace(/^[\s+!:|]*/, '')}`);
  return [...shown, '    other threads, innermost frame:', ...rest].join('\n');
}
async function lookAt(run, why) {
  standstills += 1;
  const head = `\n=== ${clock(Date.now())} run ${run.number} ${why}; its last lines:\n${run.output.split('\n').slice(-9).join('\n')}\nothers running: ${[...running.values()].filter(other => other !== run).map(other => `${other.number} heard ${((Date.now() - other.heard) / 1000).toFixed(1)} s ago`).join(', ')}`;
  const mac = process.platform === 'darwin';
  const [load, memory, processes] = await Promise.all([ask('uptime', []), mac ? ask('sysctl', ['vm.swapusage', 'kern.memorystatus_vm_pressure_level']) : '', family(run.child.pid)]);
  const table = processes.map(row => `  ${row.id} cpu ${row.cpu} ${row.stat} ${row.time} ${row.kind} ${row.service}`).join('\n');
  const samples = !mac ? [] : await Promise.all(processes.filter(row => /headless|chrom/i.test(row.command) && !/storage/.test(row.service)).map(async row => {
    const file = `/tmp/sample-${run.number}-${run.looked}-${row.id}.txt`;
    const said = await ask('sudo', ['-n', 'sample', String(row.id), '1', '10', '-mayDie', '-file', file]);
    const text = await ask('sudo', ['-n', 'cat', file]);
    return `--- sample of ${row.id} (${row.kind} ${row.service})\n${/Thread_/.test(text) ? stacks(text) : `${said}\n${text.slice(0, 600)}`}`;
  }));
  console.log([head, load.trim(), memory.trim(), table, ...samples].filter(Boolean).join('\n'));
}

const once = () => new Promise(resolve => {
  const run = { number:0, started:Date.now(), heard:Date.now(), output:'', looked:0 };
  runs += 1;
  run.number = runs;
  run.child = spawn(process.execPath, [...preload, cut], { stdio:['ignore', 'pipe', 'pipe'], env:{ ...process.env, DEBUG:'pw:api,pw:browser', DEBUG_COLORS:'0' } });
  running.set(run.number, run);
  const hear = chunk => { run.output += chunk; run.heard = Date.now(); };
  run.child.stdout.on('data', hear);
  run.child.stderr.on('data', hear);
  run.child.on('close', code => {
    running.delete(run.number);
    const ms = Date.now() - run.started;
    times.push(ms);
    if (code) {
      bad += 1;
      console.log(`\n--- run ${run.number} failed after ${(ms / 1000).toFixed(1)}s\n${run.output.split('\n').slice(-120).join('\n').trim()}`);
    }
    // Where a slow run stood still: the log lines on both sides of every gap.
    const lines = run.output.split('\n').map(line => ({ line, at:Date.parse(/^(\S+Z) /.exec(line)?.[1] || '') })).filter(item => item.at);
    const gaps = lines.slice(1).map((item, index) => ({ ms:item.at - lines[index].at, before:lines[index].line, after:item.line })).filter(gap => gap.ms >= 3000);
    if (gaps.length) console.log(`\n>>> run ${run.number} took ${(ms / 1000).toFixed(1)} s, ${code ? 'failed' : 'passed'}; it stood still\n${gaps.map(gap => `  ${(gap.ms / 1000).toFixed(1)} s between\n    ${gap.before.slice(0, 200)}\n    ${gap.after.slice(0, 200)}`).join('\n')}`);
    if (times.length % 50 === 0) console.log(`${times.length} runs, ${bad} failed`);
    resolve();
  });
});

let beat = Date.now();
const watch = setInterval(() => {
  const now = Date.now();
  // The watcher itself late means that the whole machine stood still.
  if (now - beat > 3000) console.log(`${clock(now)} the whole machine stood still for ${((now - beat) / 1000).toFixed(1)} s`);
  for (const run of running.values()) {
    if (standstills >= 15 || run.looked >= 3) continue;
    const quiet = now - run.heard;
    const why = quiet > quietMs * (run.looked + 1) ? `has said nothing for ${(quiet / 1000).toFixed(1)} s` : !run.looked && now - run.started > 30000 ? 'is still going after 30 s' : '';
    if (why) { run.looked += 1; lookAt(run, why); }
  }
  beat = Date.now();
}, 500);

Promise.all(Array.from({ length: copies }, async () => { while (Date.now() < until) await once(); })).then(() => {
  clearInterval(watch);
  fs.rmSync(cut, { force: true });
  times.sort((a, b) => a - b);
  const at = share => (times[Math.min(times.length - 1, Math.floor(times.length * share))] / 1000).toFixed(1);
  console.log(`\n${times.length} runs, ${bad} failed, ${standstills} standstills seen; ${at(0)} to ${at(1)} s, median ${at(0.5)} s, 99% under ${at(0.99)} s; slowest: ${times.slice(-8).map(ms => (ms / 1000).toFixed(1)).join(', ')}`);
});
