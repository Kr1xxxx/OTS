// Temporary, not for main: runs the first part of test-detail-drawer-draft-ui (up to the step that timed out on macOS on
// 2026-12-25) again and again, several copies at a time, each in its own process and browser as in a normal run.
// Second round on macOS: the page now and then got no frame for up to 29 s while its timers and requests went on. This
// round compares three ways to start Chromium on the same machine at the same time: as now, with frames timed by a timer
// instead of the display link, and without the GPU process.
// Usage: node scripts/tmp-stress.js <copies> <minutes>
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const copies = Number(process.argv[2] || 3);
const minutes = Number(process.argv[3] || 5);
const kinds = {
  'as now':[],
  'timer':['--enable-features=CDPScreenshotNewSurface,ForceMacVSyncTimerForDebugging'],
  'no gpu':['--disable-gpu']
};
const names = Object.keys(kinds);
const mac = process.platform === 'darwin';

// The copy of the test measures its page: every 100 ms it asks for a frame if none is pending, and notes how long the
// frame took and how many timer ticks went by meanwhile. Many ticks and no frame: the page was alive but was not drawn.
const measure = `    await context.addInitScript(() => {
      const seen = window.__seen = { ticks:0, late:[], slowTimer:0 };
      let asked = 0, askedTick = 0, last = performance.now();
      setInterval(() => {
        const now = performance.now();
        seen.ticks += 1; seen.slowTimer = Math.max(seen.slowTimer, now - last); last = now;
        if (asked) return;
        asked = now; askedTick = seen.ticks;
        requestAnimationFrame(() => {
          const ms = performance.now() - asked;
          if (ms > 500) seen.late.push([Math.round(ms), seen.ticks - askedTick, Math.round(asked)]);
          asked = 0;
        });
      }, 100);
    });
`;
const source = fs.readFileSync(path.join(__dirname, 'test-detail-drawer-draft-ui.js'), 'utf8');
const from = source.indexOf('    // ===== 06 P1-1');
const to = source.indexOf('  } finally {', from);
const line = '    const page = await context.newPage();\n';
if (from < 0 || to < 0 || !source.includes(line)) throw new Error('markers not found');
const cut = path.join(__dirname, 'tmp-first-part.js');
fs.writeFileSync(cut, `${source.slice(0, from)}    console.log('SEEN ' + JSON.stringify(await page.evaluate(() => window.__seen)));\n    assert.deepEqual(errors, []);\n${source.slice(to)}`.replace(line, () => measure + line));
const withArgs = path.join(__dirname, 'tmp-args.js');
fs.writeFileSync(withArgs, `const { chromium } = require('playwright');
const launch = chromium.launch.bind(chromium);
chromium.launch = options => launch({ ...options, args:[...(options?.args || []), ...JSON.parse(process.env.TMP_ARGS)] });
`);
const preload = [...['stable-evaluate', 'settled-click', 'timeout-report'].map(name => path.join(__dirname, 'helpers', `${name}.js`)), withArgs].flatMap(file => ['--require', file]);
const until = Date.now() + minutes * 60000;
const clock = ms => new Date(ms).toISOString().slice(11, 23);
const running = new Map();
const done = [];
let runs = 0;
let looks = 0;

// Never the synchronous kind: while it waits, nobody reads the other runs' output, and a full pipe stops them.
const ask = (command, args, timeout = 40000) => new Promise(resolve => execFile(command, args, { timeout, maxBuffer:64 * 1024 * 1024 },
  (error, out) => resolve(error ? `${out || ''}(${String(error.message).split('\n')[0]})` : out)));
async function family(pid) {
  const rows = (await ask('ps', ['-Ao', 'pid=,ppid=,pcpu=,stat=,time=,command='])).split('\n')
    .map(row => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(row)).filter(Boolean)
    .map(([, id, parent, cpu, stat, time, command]) => ({ id:Number(id), parent:Number(parent), cpu, stat, time, command,
      kind:/--type=(\S+)/.exec(command)?.[1] || path.basename(command.split(' ')[0]) }));
  const found = [];
  const walk = id => rows.filter(row => row.parent === id).forEach(row => { found.push(row); walk(row.id); });
  walk(pid);
  return found;
}
// Out of `sample`: each thread with its number of samples and its innermost frames; the frame threads in full.
function stacks(text) {
  const lines = text.split('\n').map(row => row.slice(0, 170));
  const end = lines.findIndex(row => /^Total number in stack/.test(row));
  const starts = lines.map((row, index) => (/^\s{2,6}\d+ Thread_/.test(row) ? index : -1)).filter(index => index >= 0);
  const threads = starts.map((start, index) => lines.slice(start, starts[index + 1] || (end > start ? end : start + 200)).filter(row => row.trim()));
  return threads.map(thread => (/DisplayLink|VizCompositor/.test(thread[0]) ? thread.slice(0, 60).join('\n') : `    ${thread[0].trim()} -> ${thread.at(-1).replace(/^[\s+!:|]*/, '')}`)).join('\n');
}
async function lookAt(run) {
  looks += 1;
  const head = `\n=== ${clock(Date.now())} run ${run.number} (${run.kind}) has said nothing for ${((Date.now() - run.heard) / 1000).toFixed(1)} s; its last lines:\n${run.output.split('\n').slice(-4).join('\n')}`;
  const [load, processes] = await Promise.all([ask('uptime', []), family(run.child.pid)]);
  const samples = !mac ? [] : await Promise.all(processes.filter(row => /gpu-process|renderer/.test(row.kind)).map(async row => {
    const file = `/tmp/sample-${run.number}-${row.id}.txt`;
    const said = await ask('sudo', ['-n', 'sample', String(row.id), '1', '10', '-mayDie', '-file', file]);
    const text = await ask('sudo', ['-n', 'cat', file]);
    return `--- sample of ${row.id} (${row.kind}), taken at ${/Date\/Time:\s+(.*)/.exec(text)?.[1] || '?'}\n${/Thread_/.test(text) ? stacks(text) : `${said}\n${text.slice(0, 300)}`}`;
  }));
  console.log([head, load.trim(), ...processes.map(row => `  ${row.id} cpu ${row.cpu} ${row.stat} ${row.time} ${row.kind}`), ...samples].filter(Boolean).join('\n'));
}

const once = () => new Promise(resolve => {
  runs += 1;
  const run = { number:runs, kind:names[runs % names.length], started:Date.now(), heard:Date.now(), output:'', looked:false };
  run.child = spawn(process.execPath, [...preload, cut], { stdio:['ignore', 'pipe', 'pipe'], env:{ ...process.env, DEBUG:'pw:api,pw:browser', DEBUG_COLORS:'0', TMP_ARGS:JSON.stringify(kinds[run.kind]) } });
  running.set(run.number, run);
  const hear = chunk => { run.output += chunk; run.heard = Date.now(); };
  run.child.stdout.on('data', hear);
  run.child.stderr.on('data', hear);
  run.child.on('close', code => {
    running.delete(run.number);
    const lines = run.output.split('\n').map(text => ({ text, at:Date.parse(/^(\S+Z) /.exec(text)?.[1] || '') })).filter(item => item.at);
    const closing = lines.findIndex(item => item.text.includes('<gracefully close start>'));
    const gaps = lines.slice(1).map((item, index) => ({ ms:item.at - lines[index].at, before:lines[index].text, after:item.text, inPage:closing < 0 || index < closing })).filter(gap => gap.ms >= 3000 && gap.inPage);
    const ended = lines.find(item => /process did exit|<kill>/.test(item.text));
    const seen = JSON.parse(/^SEEN (.*)$/m.exec(run.output)?.[1] || 'null');
    done.push({ kind:run.kind, code, ms:Date.now() - run.started, close:closing < 0 || !ended ? 0 : ended.at - lines[closing].at, killed:run.output.includes('<kill>'), gaps, late:seen?.late || [], slowTimer:seen?.slowTimer || 0 });
    if (code) console.log(`\n--- run ${run.number} (${run.kind}) failed after ${((Date.now() - run.started) / 1000).toFixed(1)}s\n${run.output.split('\n').slice(-120).join('\n').trim()}`);
    if (gaps.length || seen?.late.some(([ms]) => ms > 2000)) {
      console.log(`\n>>> run ${run.number} (${run.kind}) took ${((Date.now() - run.started) / 1000).toFixed(1)} s, ${code ? 'failed' : 'passed'}; late frames [ms, timer ticks meanwhile, asked at]: ${JSON.stringify(seen?.late)}; slowest timer ${Math.round(seen?.slowTimer || 0)} ms\n${gaps.map(gap => `  ${(gap.ms / 1000).toFixed(1)} s between ${gap.before.slice(11, 130)}  AND  ${gap.after.slice(11, 130)}`).join('\n')}`);
    }
    if (done.length % 50 === 0) console.log(`${done.length} runs, ${done.filter(item => item.code).length} failed`);
    resolve();
  });
});

const watch = setInterval(() => {
  for (const run of running.values()) {
    if (looks >= 8 || run.looked || run.kind !== 'as now' || Date.now() - run.heard < 3500 || run.output.includes('<gracefully close start>') || !run.output.includes('page.goto succeeded') && !run.output.includes('frame.goto succeeded')) continue;
    run.looked = true;
    lookAt(run);
  }
}, 250);

Promise.all(Array.from({ length: copies }, async () => { while (Date.now() < until) await once(); })).then(() => {
  clearInterval(watch);
  fs.rmSync(cut, { force: true });
  fs.rmSync(withArgs, { force: true });
  const show = values => {
    const sorted = [...values].sort((a, b) => a - b);
    const at = share => ((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] || 0) / 1000).toFixed(1);
    return `median ${at(0.5)}, 90% ${at(0.9)}, longest ${at(1)} s`;
  };
  console.log(`\nSUMMARY ${copies} copies, ${done.length} runs`);
  for (const kind of names) {
    const all = done.filter(item => item.kind === kind);
    const late = all.flatMap(item => item.late);
    console.log(`SUMMARY ${kind}: ${all.length} runs, ${all.filter(item => item.code).length} failed; whole run ${show(all.map(item => item.ms))}; closing ${show(all.map(item => item.close))}, ${all.filter(item => item.killed).length} killed`);
    console.log(`SUMMARY ${kind}: standstills of 3 s or more in the page in ${all.filter(item => item.gaps.length).length} runs, longest ${Math.max(0, ...all.flatMap(item => item.gaps.map(gap => gap.ms))) / 1000} s; frames that took over 0.5 s: ${late.length}, 1 s: ${late.filter(([ms]) => ms > 1000).length}, 3 s: ${late.filter(([ms]) => ms > 3000).length}, 10 s: ${late.filter(([ms]) => ms > 10000).length}, longest ${Math.max(0, ...late.map(([ms]) => ms)) / 1000} s; slowest timer ${Math.round(Math.max(0, ...all.map(item => item.slowTimer)))} ms`);
  }
});
