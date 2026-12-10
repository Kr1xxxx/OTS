// Today's Turkish lira → RMB rate, for renewals billed in TRY (土耳其区 App Store) on the 续费 page.
// Same rule as the dollar (usd-cny-rate.js): the Bank of China 现汇买入价, asked once a day. 工商银行 quotes no
// lira, so there is no second bank to take the lower of. When the Bank of China fails, the European Central
// Bank's reference rates give lira → RMB through the euro (CNY per EUR ÷ TRY per EUR); that is a middle rate,
// a little above a bank's buying price, and is used only then. When every source fails the last answer is kept.
const { createBankRate, parseBocBuyRate } = require('./usd-cny-rate');

// One lira has been worth between about 0.1 and 1.5 RMB in the last fifteen years; anything outside a wide band
// around that is a misread cell (a price per 1 instead of per 100, or the wrong row).
const MIN_RATE = 0.005;
const MAX_RATE = 3;
function plausibleTryRate(value) {
  return Number.isFinite(value) && value >= MIN_RATE && value <= MAX_RATE;
}

function parseBocTryBuyRate(html = '') {
  return parseBocBuyRate(html, { name:'土耳其里拉', plausible:plausibleTryRate });
}

// https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml: <Cube time='2031-04-04'> with one
// <Cube currency='TRY' rate='…'/> per currency, rates per 1 EUR.
function parseEcbTryCnyRate(xml = '') {
  const text = String(xml || '');
  const day = text.match(/<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]/)?.[1] || '';
  const perEuro = code => Number(text.match(new RegExp(`<Cube\\s+currency=['"]${code}['"]\\s+rate=['"]([0-9.]+)['"]`))?.[1]);
  const cny = perEuro('CNY');
  const lira = perEuro('TRY');
  if (!(cny > 0) || !(lira > 0)) throw new Error('欧洲央行汇率：没找到人民币或里拉');
  const rate = cny / lira;
  if (!plausibleTryRate(rate)) throw new Error(`欧洲央行汇率：里拉折人民币不对（${rate}）`);
  return { rate:Math.round(rate * 10000) / 10000, publishedAt:day };
}

const trySources = [
  { id:'boc', label:'中国银行现汇买入价', url:() => 'https://www.boc.cn/sourcedb/whpj/', parse:parseBocTryBuyRate },
  { id:'ecb', label:'欧洲央行参考汇率', url:() => 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml', parse:parseEcbTryCnyRate, fallback:true }
];

function createTryCnyRate(options) {
  return { queryTryCnyRate:createBankRate({ sources:trySources, plausible:plausibleTryRate, ...options }).query };
}

module.exports = { createTryCnyRate, parseBocTryBuyRate, parseEcbTryCnyRate, plausibleTryRate, trySources };
