// Temporary, not for main: runs the UI tests with clicks as long as a person's (tmp-human-click.js) and lists the clicks
// the page lost. A test that fails runs again the same way, and once with clicks as short as usual.
// Usage: OTS_TEST_BROWSER=webkit SHARD=1/6 node scripts/tmp-human-click-run.js <copies> [filter ...]
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const copies = Number(process.argv[2] || 3), filters = process.argv.slice(3);
const [part, parts] = (process.env.SHARD || '1/1').split('/').map(Number);
const webkit = process.env.OTS_TEST_BROWSER === 'webkit';
const skip = ['test-whatsapp-chrome.js', 'test-tracking-api.js', ...(webkit ? ['test-webkit-interactions-ui.js'] : [])];
const files = fs.readdirSync(__dirname)
  .filter(name => /^test-.*\.js$/.test(name) && !skip.includes(name) && /require\('playwright'\)|helpers\/board-page|helpers\/my-tasks-page/.test(fs.readFileSync(path.join(__dirname, name), 'utf8')))
  .filter(name => !filters.length || filters.some(filter => name.includes(filter)))
  .filter((name, index) => index % parts === part - 1);
const helpers = ['stable-evaluate', 'settled-click', 'timeout-report', ...(webkit ? ['use-webkit'] : [])].map(name => path.join(__dirname, 'helpers', `${name}.js`));
const started = Date.now();

function run(file, hold) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const preload = [path.join(__dirname, 'tmp-human-click.js'), ...helpers].flatMap(name => ['--require', name]);
    const child = spawn(process.execPath, [...preload, path.join(__dirname, file)], { cwd:path.join(__dirname, '..'), env:{ ...process.env, HOLD_MS:String(hold), TRADE_RATES_OFFLINE:'1' } });
    let text = '';
    child.stdout.on('data', data => { text += data; });
    child.stderr.on('data', data => { text += data; });
    const killer = setTimeout(() => child.kill('SIGKILL'), 300000);
    child.on('close', code => {
      clearTimeout(killer);
      resolve({ ok:code === 0, seconds:((Date.now() - t0) / 1000).toFixed(1), text, lost:text.split('\n').filter(row => row.startsWith('[lost-click]')) });
    });
  });
}
async function worker(queue) {
  for (let file = queue.shift(); file; file = queue.shift()) {
    const first = await run(file, 100);
    if (first.ok && !first.lost.length) { console.log(`ok    ${file} ${first.seconds} s`); continue; }
    const second = first.ok ? null : await run(file, 100);
    const plain = first.ok ? null : await run(file, 0);
    console.log([`${first.ok ? 'ok   ' : 'FAIL '} ${file} ${first.seconds} s${first.ok ? '' : `; again: ${second.ok ? 'ok' : 'FAIL'}; short clicks: ${plain.ok ? 'ok' : 'FAIL'}`}`,
      ...first.lost.map(row => `      ${row}`),
      ...(first.ok ? [] : first.text.split('\n').filter(row => row.trim() && !row.startsWith('[lost-click]')).slice(0, 45).map(row => `      | ${row.slice(0, 260)}`))].join('\n'));
  }
}
const queue = [...files];
Promise.all(Array.from({ length:copies }, () => worker(queue))).then(() => console.log(`done: ${files.length} tests in ${((Date.now() - started) / 1000).toFixed(0)} s`));
