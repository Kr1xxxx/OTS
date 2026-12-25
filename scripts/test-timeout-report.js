#!/usr/bin/env node
// helpers/timeout-report.js：等待超时的时候，把当时页面的样子写进测试的输出；没超时、或本来就只等一小会儿的，一个字都不写。
// 在另一个进程里跑一遍，读它写了什么。
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const child = async () => {
  // 只为让这个文件也在 WebKit 那几组里跑（run-tests.js 按 require('playwright') 认）；浏览器由 board-page 开。
  const { launchBrowser, openBoard } = require(process.env.BOARD_PAGE);
  const browser = await launchBrowser();
  const order = { id:'k1', num:'K9001', client:'Demo Co', amount:900, paidAmount:0, orderType:'定金订单', stage:'quote', currency:'USD', country:'Demoland', createdAt:'2026-01-02', orderMonth:'2026-01', logs:[] };
  const { page } = await openBoard(browser, { orders:[order] });
  const saved = () => state.orders[0].note === 'made-up note' && !document.getElementById('orderModal').classList.contains('open');
  const wait = timeout => page.waitForFunction(saved, null, { timeout }).then(() => 'came', error => error.name);
  const answers = [];
  await page.route('**/api/save', route => answers.push(route));
  await page.evaluate(() => { setTimeout(() => { throw new Error('made-up page error'); }); openOrder('k1'); });
  await page.locator('#orderForm [name="note"]').fill('made-up note');
  await page.locator('#orderSaveBtn').click();
  console.log(`short: ${await wait(200)}`);
  console.log(`long: ${await wait(1500)}`);
  await answers[0].fulfill({ json:{ ok:true, revision:1, backup:{ ok:true, skipped:true } } });
  console.log(`answered: ${await wait(10000)}`);
  await browser.close();
};

const run = spawnSync(process.execPath, ['--require', path.join(__dirname, 'helpers', 'timeout-report.js'), '-e', `(${child})().catch(error => { console.error(error); process.exit(1); })`], {
  encoding:'utf8',
  env:{ ...process.env, BOARD_PAGE:path.join(__dirname, 'helpers', 'board-page.js'), OTS_TIMEOUT_REPORT_MS:'1000' }
});
const shown = `${run.stdout}\n${run.stderr}`;
assert.equal(run.status, 0, shown);
assert.match(run.stdout, /^short: TimeoutError\nlong: TimeoutError\nanswered: came$/m, '错误照样交给测试');
assert.equal(run.stderr.split('[timeout-report]').length - 1, 1, `只有等得久的那一次写：\n${shown}`);
const line = name => run.stderr.split('\n').find(text => text.startsWith(`  ${name}: `)) || '';
assert.match(line('the awaited condition now'), /false$/);
assert.match(line('frames drawn in 300 ms'), /: [1-9]\d*$/, '页面还在画');
assert.match(line('open'), /orderModal/);
assert.match(line('fields'), /"note":"made-up note"/, '弹窗里填了什么');
assert.match(line('pressed'), /button#orderSaveBtn/, '最后按的是哪个');
assert.match(line('save'), /"phase":"saving"/);
assert.match(line('saving'), /form#orderForm saving inert/);
assert.match(line('page errors'), /made-up page error/);
assert.match(line('requests'), /POST \S+\/api\/save: no answer yet/, '哪个请求没有回音');
console.log('Timeout report tests passed: a long wait that gives up says what the page looked like, a short one and one that comes true stay quiet, and the test still gets its error.');
