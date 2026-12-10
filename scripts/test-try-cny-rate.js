#!/usr/bin/env node
// Today's Turkish lira → RMB rate for the 续费 page: the Bank of China table's 土耳其里拉 row (现汇买入价 per 100),
// the European Central Bank's daily rates as the fallback (CNY per EUR ÷ TRY per EUR) used only when the Bank of
// China fails, numbers that cannot be a lira rate refused, and the same once-a-day cache as the dollar rate.
// Every table and XML below is made up in the shape of the real answers; the numbers are not real rates.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTryCnyRate, parseBocTryBuyRate, parseEcbTryCnyRate } = require('../mac-app/try-cny-rate');
const { parseBocUsdBuyRate } = require('../mac-app/usd-cny-rate');

const header = ['货币名称', '现汇买入价', '现钞买入价', '现汇卖出价', '现钞卖出价', '中行折算价', '发布日期', '发布时间'];
const row = (cells, tag = 'td') => `<tr>${cells.map(cell => `<${tag}>${cell}</${tag}>`).join('')}</tr>`;
const table = rows => `<html><head><meta charset="utf-8"></head><body><table>${row(header, 'th')}${rows.map(cells => row(cells)).join('')}</table></body></html>`;
const dollar = ['美元', '612.34', '607.50', '614.90', '614.90', '613.10', '2031/04/05 09:15:00', '09:15:00'];
const lira = buy => ['土耳其里拉', buy, buy, '15.20', '15.20', '14.30', '2031/04/05 09:15:00', '09:15:00'];

assert.deepEqual(parseBocTryBuyRate(table([dollar, lira('13.41')])), { rate:0.1341, publishedAt:'2031-04-05 09:15' }, 'the lira row, per 100');
assert.equal(parseBocUsdBuyRate(table([dollar, lira('13.41')])).rate, 6.1234, 'the dollar row is still read the same');
assert.throws(() => parseBocTryBuyRate(table([dollar])), /土耳其里拉/, 'no lira row: an error');
assert.throws(() => parseBocTryBuyRate(table([lira('')])), /不对/, 'an empty buying price is refused');
assert.throws(() => parseBocTryBuyRate(table([lira('1341')])), /不对/, 'a number far too high is refused');

const ecb = (lira, yuan) => `<?xml version="1.0" encoding="UTF-8"?><gesmes:Envelope><Cube><Cube time='2031-04-04'>
<Cube currency='USD' rate='1.0800'/><Cube currency='CNY' rate='${yuan}'/><Cube currency='TRY' rate='${lira}'/></Cube></Cube></gesmes:Envelope>`;
assert.deepEqual(parseEcbTryCnyRate(ecb('50.00', '7.0000')), { rate:0.14, publishedAt:'2031-04-04' }, 'through the euro: 7 ÷ 50');
assert.throws(() => parseEcbTryCnyRate(ecb('', '7.0000')), /里拉/);
assert.throws(() => parseEcbTryCnyRate('<html>busy</html>'), /里拉/);

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-try-cny-'));
  try {
    const cacheFile = path.join(dir, 'try-cny-rate-cache.json');
    let clock = Date.parse('2031-04-05T02:00:00Z');
    const requests = [];
    const answers = { boc:table([dollar, lira('13.41')]), ecb:ecb('50.00', '7.0000') };
    const sourceOf = url => ({ 'www.boc.cn':'boc', 'www.ecb.europa.eu':'ecb' })[new URL(url).hostname];
    const { queryTryCnyRate } = createTryCnyRate({
      cacheFile,
      now:() => clock,
      requestText: async url => {
        requests.push(sourceOf(url));
        const answer = answers[sourceOf(url)];
        if (answer instanceof Error) throw answer;
        return Buffer.from(answer);
      }
    });
    const cache = () => JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const waitForCache = async check => {
      for (let tries = 0; tries < 200 && (!fs.existsSync(cacheFile) || !check(cache())); tries += 1) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(check(cache()), `cache: ${JSON.stringify(cache())}`);
    };
    const hours = n => n * 60 * 60 * 1000;

    // The Bank of China answers: its rate, even though the ECB middle rate is there too (it is only the fallback).
    const first = await queryTryCnyRate();
    assert.deepEqual(requests.sort(), ['boc', 'ecb']);
    assert.equal(first.source, 'boc');
    assert.equal(first.rate, 0.1341);
    assert.deepEqual(first.quotes.map(quote => quote.source), ['boc'], 'the fallback is not compared with the bank');
    assert.deepEqual(first.failed, []);

    // Asked once a day.
    clock += hours(5);
    assert.equal((await queryTryCnyRate()).cached, true);
    assert.equal(requests.length, 2);

    // Next day the Bank of China fails: the old answer at once, then the ECB rate, and the cache says BOC failed.
    clock += hours(24);
    answers.boc = new Error('offline');
    const stale = await queryTryCnyRate();
    assert.equal(stale.stale, true);
    assert.equal(stale.rate, 0.1341);
    await waitForCache(c => c.source === 'ecb');
    assert.deepEqual({ rate:cache().rate, failed:cache().failed, label:cache().sourceLabel }, { rate:0.14, failed:['boc'], label:'欧洲央行参考汇率' });

    // Everything fails: the last answer is kept.
    clock += hours(24);
    answers.ecb = new Error('offline too');
    assert.equal((await queryTryCnyRate()).rate, 0.14);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(cache().rate, 0.14, 'a failed renewal leaves the cache alone');

    // No cache and nothing works: an error naming both sources.
    fs.rmSync(cacheFile);
    await assert.rejects(queryTryCnyRate(), error => ['中国银行', '欧洲央行'].every(name => error.message.includes(name)));
    assert.equal(fs.existsSync(cacheFile), false);
  } finally {
    fs.rmSync(dir, { recursive:true, force:true });
  }
  console.log('TRY/CNY rate tests passed: BOC lira row, ECB cross rate as fallback only, bad numbers refused, once a day, stale served while renewing, failures keep the old answer.');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
