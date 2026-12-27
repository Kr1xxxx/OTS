#!/usr/bin/env node
// 利润的算法：说明里那张单（K10106）逐项对到分，估货款、订单额、退款、多收、0 元单、外币、没填货款各一例，
// 然后一百多张随机的单加上费用和续费，用另一种写法（按月底累计、浮点数）重算一整年，每个月、每一项都要一样。数全是编的。
const assert = require('node:assert/strict');
const { openProfit, order, k10106, rates } = require('./helpers/profit-page');

const channels = ['阿里巴巴', 'PayPal', '西联', 'Zelle', 'Stripe', 'TT'];
const feeRates = { 阿里巴巴:[2, 0], PayPal:[4.4, .3], 西联:[0, 0], Zelle:[0, 0], Stripe:[4.4, .3], TT:[0, 0] };
const months = Array.from({ length:12 }, (_, index) => `2026-${String(index + 1).padStart(2, '0')}`);
const cents = value => Math.sign(value) * Math.round(Math.abs(value) * 100 + 1e-6);
const rateOf = month => rates[Object.keys(rates).filter(key => key <= month).pop() || '2026-05'];
const sum = list => list.reduce((total, value) => total + value, 0);

// 固定的随机数：每次跑都是同一批单。
let seed = 20261226;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = list => list[Math.floor(random() * list.length)];
const money = max => Math.round(random() * max * 100) / 100;
const dayIn = (from, to) => new Date(Date.parse(from) + random() * (Date.parse(to) - Date.parse(from))).toISOString().slice(0, 10);
function randomOrders(count) {
  return Array.from({ length:count }, (_, index) => {
    const createdAt = dayIn('2025-11-01', '2026-12-20');
    const amount = random() < .05 ? 0 : money(6000) + 20;
    const fields = {
      createdAt, amount, currency:pick(['USD', 'USD', 'USD', 'EUR', 'CNY']), paymentChannel:pick(channels), productType:pick(['睫毛', '假发']),
      stage:pick(['production', 'balance', 'shipment', 'done', 'quote']), isDraft:random() < .06,
      ...(random() < .75 ? { costGoods:money(9000) } : {}), ...(random() < .7 ? { costFreight:money(600) } : {})
    };
    const payments = [];
    if (amount && random() < .85) {
      const first = Math.round(amount * (.2 + random() * .3) * 100) / 100;
      payments.push([dayIn(createdAt, '2026-12-26'), first, pick(channels)]);
      if (random() < .7) payments.push([dayIn(createdAt, '2026-12-26'), Math.round((amount - first) * 100) / 100, undefined, random() < .3 ? { fee:money(80) } : {}]);
    }
    return order(`r${index}`, fields, payments);
  });
}
// 欧元按欧洲央行的汇率折美元，一天一个价。
const ecbRates = [{ date:'2025-10-01', rates:{ USD:1.08 } }, { date:'2026-06-01', rates:{ USD:1.12 } }, { date:'2026-10-01', rates:{ USD:1.17 } }];
const usdOf = (currency, date) => currency === 'EUR' ? ecbRates.filter(row => row.date <= date).pop().rates.USD : 1;
const toCny = (amount, currency, date, month) => currency === 'CNY' ? amount : amount * usdOf(currency, date) * rateOf(month);

// 另一种写法：不一笔一笔算差，按「到这个月底累计收了多少」减「到上个月底」。
function expectedYear(orders, { basis = 'paid', ratio = {} } = {}) {
  const rows = Object.fromEntries(['income', 'missing', 'goods', 'freight', 'fee'].map(key => [key, months.map(() => 0)]));
  orders.filter(o => !o.isDraft && o.stage !== 'quote').forEach(o => {
    const payments = o.payments || [];
    const feeOf = (channel, cny, month) => cents(cny * feeRates[channel][0] / 100 + feeRates[channel][1] * rateOf(month));
    const orderCny = toCny(o.amount, o.currency, o.createdAt, o.orderMonth);
    const goods = o.costGoods !== undefined ? cents(o.costGoods) : ratio[o.productType] ? cents(orderCny * ratio[o.productType] / 100) : null;
    const freight = cents(o.costFreight || 0);
    const paymentFee = p => p.fee !== undefined ? cents(p.fee) : feeOf(p.channel, toCny(p.amount, o.currency, p.date, p.date.slice(0, 7)), p.date.slice(0, 7));
    const add = (index, income, part) => {
      rows.income[index] += income;
      if (goods === null) rows.missing[index] += income;
      else Object.entries(part).forEach(([key, value]) => { rows[key][index] += value; });
    };
    if (basis === 'amount') {
      const index = months.indexOf(o.orderMonth);
      if (index < 0) return;
      const due = Math.round((o.amount - o.paidAmount) * 100) / 100;
      const fee = sum(payments.map(paymentFee)) + (due > 0 ? feeOf(o.paymentChannel, toCny(due, o.currency, o.createdAt, o.orderMonth), o.orderMonth) : 0);
      add(index, cents(orderCny), { goods, freight, fee });
      return;
    }
    if (!o.amount) {
      const index = months.indexOf(o.orderMonth);
      if (index >= 0 && (goods || freight)) add(index, 0, { goods, freight, fee:0 });
      return;
    }
    const part = month => Math.min(1, sum(payments.filter(p => p.date.slice(0, 7) <= month).map(p => p.amount)) / o.amount);
    months.forEach((month, index) => {
      const own = payments.filter(p => p.date.slice(0, 7) === month);
      if (!own.length) return;
      const before = part(index ? months[index - 1] : '2025-12');
      add(index, sum(own.map(p => cents(toCny(p.amount, o.currency, p.date, month)))), {
        goods:Math.round((goods || 0) * part(month)) - Math.round((goods || 0) * before),
        freight:Math.round(freight * part(month)) - Math.round(freight * before),
        fee:sum(own.map(paymentFee))
      });
    });
  });
  return rows;
}

(async () => {
  const orders = [
    k10106,
    order('nogoods', { amount:1000, productType:'假发' }, [['2026-12-01', 400, '阿里巴巴']]),
    order('freegoods', { amount:100, costGoods:0 }, [['2026-12-02', 100, 'TT']]),
    order('refund', { amount:500, costGoods:1000, costFreight:100 }, [['2026-10-05', 500, 'PayPal'], ['2026-12-05', -200, 'PayPal']]),
    order('gift', { amount:0, costGoods:150, costFreight:210.5, createdAt:'2026-10-08' }),
    order('rmb', { amount:7000, currency:'CNY', costGoods:4000 }, [['2026-12-03', 7000, 'PayPal']]),
    order('lira', { amount:900, currency:'TRY', costGoods:100 }, [['2026-12-03', 900, 'TT']]),
    order('actual', { amount:1000, costGoods:2000 }, [['2026-12-10', 1000, 'Stripe', { fee:300 }]]),
    order('quote', { amount:800, stage:'quote', costGoods:1 }, [['2026-12-10', 100]])
  ];
  const first = await openProfit({ orders });
  const { browser, page, errors } = first;
  try {
    const profit = (id, settings = {}) => page.evaluate(([id, settings]) => {
      const { receipts, lines, ...rest } = orderProfit(state.orders.find(o => o.id === id), normalizeProfitSettings(settings));
      return { ...rest, lines, fees:receipts.map(item => item.fee) };
    }, [id, settings]);

    // 画布和说明里算到底的那张单：每个月和整张单，对到分。
    const example = await profit('k10106');
    assert.deepEqual(example.lines, [
      { month:'2026-11', income:141600, goods:49612, freight:4031, fee:6443 },
      { month:'2026-12', income:773900, goods:270388, freight:21969, fee:34265 }
    ]);
    assert.deepEqual([example.income, example.goods, example.freight, example.fee, example.gross], [915500, 320000, 26000, 40708, 528792]);
    assert.equal((example.margin * 100).toFixed(1), '57.8');
    assert.equal(example.expected, false, '收齐了，不标预计');
    // 按订单额：整张单在下单那个月，收入按下单月的汇率，手续费照实际收的两笔。
    const byAmount = await profit('k10106', { incomeBasis:'amount' });
    assert.deepEqual(byAmount.lines, [{ month:'2026-11', income:913320, goods:320000, freight:26000, fee:40708 }]);
    assert.equal(byAmount.gross, 913320 - 320000 - 26000 - 40708);

    // 没填货款：不出毛利；开了估算、这种产品有比例才估；填了 0 是真的 0。还没收的按今天的汇率和这张单的收款方式估一笔。
    let item = await profit('nogoods');
    assert.deepEqual([item.goods, item.gross, item.margin, item.expected], [null, null, null, true]);
    assert.equal(item.income, 284000 + 426000);
    assert.equal(item.fee, 5680 + cents(600 * 7.1 * .044 + .3 * 7.1));
    item = await profit('nogoods', { estimateGoods:true, goodsRatio:{ 假发:40 } });
    assert.deepEqual([item.goods, item.estimated], [cents(1000 * 7.08 * .4), true], '估的货款按下单那个月的汇率');
    assert.equal(item.lines[0].goods, Math.round(cents(1000 * 7.08 * .4) * .4), '收了四成，记四成');
    assert.equal((await profit('nogoods', { estimateGoods:true, goodsRatio:{ 睫毛:40 } })).goods, null, '别的产品的比例不算');
    assert.equal((await profit('nogoods', { estimateGoods:false, goodsRatio:{ 假发:40 } })).goods, null, '选了不估，填了比例也不估');
    item = await profit('freegoods', { estimateGoods:true, goodsRatio:{ 睫毛:40 } });
    assert.deepEqual([item.goods, item.estimated, item.gross], [0, false, 71000], '货款填 0 就是 0');

    // 退款：那个月收入减少，货款和运费跟着退回去一部分，退款没有手续费。
    item = await profit('refund');
    assert.deepEqual(item.lines, [
      { month:'2026-10', income:352500, goods:100000, freight:10000, fee:cents(500 * 7.05 * .044 + .3 * 7.05) },
      { month:'2026-12', income:-142000, goods:-40000, freight:-4000, fee:0 }
    ]);
    // 多收了（读数据时会截到订单金额，正在改金额的抽屉里碰得到）：成本最多记十成。0 元单：花掉的记在下单那个月。
    assert.deepEqual(await page.evaluate(() => orderProfit({ ...state.orders.find(o => o.id === 'k10106'), amount:200 }).lines.map(line => line.goods)), [320000, 0]);
    assert.deepEqual((await profit('gift')).lines, [{ month:'2026-10', income:0, goods:15000, freight:21050, fee:0 }]);
    // 人民币的单不折；固定的那 0.30 美元按当月汇率。没有汇率的币种什么都不算。手改过的手续费照填的。
    item = await profit('rmb');
    assert.deepEqual([item.income, item.fee], [700000, cents(7000 * .044 + .3 * 7.1)]);
    assert.deepEqual([(await profit('lira')).rateMissing, (await profit('lira')).lines], [true, []]);
    assert.deepEqual((await profit('actual')).fees, [30000]);

    // 一年：报价单不进；没填货款的收入单独列，不进毛利；没有汇率的报出来。
    const small = await page.evaluate(() => {
      const data = profitYearData(2026);
      return { ...data, orders:data.orders.length, missingOrders:data.missingOrders.map(item => item.order.id), rateMissing:data.rateMissing.map(o => o.id) };
    });
    assert.deepEqual([small.missingOrders, small.rateMissing, small.orders], [['nogoods'], ['lira'], 7]);
    assert.equal(small.missing[11], 284000);
    assert.equal(sum(small.gross), sum(small.income) - sum(small.missing) - sum(small.goods) - sum(small.freight) - sum(small.fee));

    // 0 元单只填了运费：照减，不当成「没填货款」丢掉；开了估算也不标「估」。
    // 发了货没收齐的：没减的货款和运费要报出来；把订单金额改成实际收到的数（一分没收到就是 0），就全部减掉。
    const special = await page.evaluate(([sample, closed, never, making]) => {
      state.orders = [sample, closed, never, making];
      const year = settings => { const { goods, freight, missingOrders, estimated, owing, unspent } = profitYearData(2026, normalizeProfitSettings(settings)); return { cost:[...goods, ...freight].reduce((sum, value) => sum + value, 0), missing:missingOrders.length, estimated, owing, unspent }; };
      const before = [year({}), year({ estimateGoods:true, goodsRatio:{ 睫毛:40 } }), year({ incomeBasis:'amount' }).owing, profitYearData(2025).owing];
      state.orders = [sample, { ...closed, amount:200 }, { ...never, amount:0 }];
      return [...before, year({})];
    }, [
      order('sample', { costFreight:210.5, createdAt:'2026-12-08' }),
      order('closed', { amount:1290, costGoods:3200, costFreight:260, stage:'done' }, [['2026-11-21', 200]]),
      order('never', { amount:900, costGoods:2000, stage:'shipment' }),
      order('making', { amount:1000, costGoods:500 }, [['2026-12-01', 500]])
    ]);
    const paidPart = 49612 + 4031;
    const before = { cost:21050 + paidPart + 25000, missing:0, estimated:0, owing:2, unspent:320000 + 26000 - paidPart + 200000 };
    assert.deepEqual(special, [before, before, 0, 0, { cost:21050 + 346000 + 200000, missing:0, estimated:0, owing:0, unspent:0 }]);

    // 设置读进来：认不出的回默认，0 是有效的费率，比例只留大于 0、不超过 100 的。
    const cleaned = await page.evaluate(() => [normalizeProfitSettings(null), normalizeProfitSettings({ incomeBasis:'x', estimateGoods:'yes', goodsRatio:{ 睫毛:0, 假发:'35', 旧:120 }, feeRates:{ Stripe:{ percent:0, fixedUsd:'.5' }, PayPal:{ percent:-1 }, 旧方式:{ percent:3 } }, includeRenewals:false, renewalYearly:'charge' })]);
    assert.deepEqual(cleaned[0], await page.evaluate(() => defaultProfitSettings()));
    assert.deepEqual([cleaned[1].incomeBasis, cleaned[1].estimateGoods, cleaned[1].goodsRatio], ['paid', false, { 假发:35 }]);
    assert.deepEqual([cleaned[1].feeRates.Stripe, cleaned[1].feeRates.PayPal, cleaned[1].feeRates.旧方式], [{ percent:0, fixedUsd:.5 }, { percent:4.4, fixedUsd:.3 }, { percent:3, fixedUsd:0 }]);
    assert.deepEqual([cleaned[1].includePlatform, cleaned[1].includeRenewals, cleaned[1].renewalYearly], [true, false, 'charge']);
    assert.deepEqual(errors, []);
    await first.context.close();

    // 一整年重算。费用：年费 12,000 从 3 月起平分 12 份，工资每月 5,000，广告两个月。续费：年付、季付、月付、按天、改过价的，还有一项不算进利润。
    const many = randomOrders(140);
    const second = await openProfit({
      browser, orders:many, ecbRates,
      costs(store) {
        store.save({ book:'platform', item:{ kind:'base', name:'基础会员', amount:12000, startsOn:'2026-03-01', endsOn:'2027-02-28' } });
        store.setMonth({ book:'platform', kind:'ad', month:'2026-02', amount:321.45 });
        store.setMonth({ book:'platform', kind:'ad', month:'2026-12', amount:80.05 });
        store.save({ book:'company', item:{ kind:'salary', per:'month', name:'工资', amount:5000, startsOn:'2026-01-01', endsOn:'2026-12-31' } });
      },
      subs:[
        { name:'年付', amount:6000, cycleCount:12, startDate:'2025-03-10' },
        { name:'年付零头', amount:100, cycleCount:12, startDate:'2026-07-31' },
        { name:'季付美元', amount:50, currency:'USD', cycleCount:3, startDate:'2025-12-05' },
        { name:'月付', amount:99.9, startDate:'2026-02-15' },
        { name:'九十天', amount:300, cycleUnit:'day', cycleCount:90, startDate:'2026-01-20' },
        { name:'手动没确认', amount:777, cycleCount:12, startDate:'2026-08-01', autoRenew:false, renewedThrough:'2026-07-01' },
        { name:'已记在公司成本', amount:888, startDate:'2026-01-01', extra:{ skipProfit:true } }
      ]
    });
    await second.page.evaluate(() => loadCosts());
    await second.page.waitForFunction(() => costState.loaded && subscriptionState.loaded);
    const usdCny = await second.page.evaluate(() => subscriptionState.usdCnyRate);
    const platform = months.map((_, index) => (index >= 2 ? 100000 : 0) + (index === 1 ? 32145 : index === 11 ? 8005 : 0));
    const company = months.map(() => 500000);
    // 续费一笔一笔列：[扣费月, 分, 平分几个月]。
    const charges = [['2025-03', 600000, 12], ['2026-03', 600000, 12], ['2026-07', 10000, 12],
      ...['2025-12', '2026-03', '2026-06', '2026-09', '2026-12'].map(month => [month, cents(50 * usdCny), 3]),
      ...months.slice(1).map(month => [month, 9990, 1]),
      ...['2026-01', '2026-04', '2026-07', '2026-10'].map(month => [month, 30000, 3])];
    const renewals = spread => months.map((_, index) => sum(charges.map(([from, total, parts]) => {
      const at = index + 12 - (Number(from.slice(0, 4)) - 2025) * 12 - Number(from.slice(5)) + 1;
      if (!spread) return at === 0 ? total : 0;
      return at < 0 || at >= parts ? 0 : at === parts - 1 ? total - Math.floor(total / parts) * (parts - 1) : Math.floor(total / parts);
    })));
    const year = settings => second.page.evaluate(settings => {
      const { income, missing, goods, freight, fee, gross, platform, company, renewals, net } = profitYearData(2026, normalizeProfitSettings(settings));
      return { income, missing, goods, freight, fee, gross, platform, company, renewals, net };
    }, settings);
    for (const [settings, options] of [
      [{}, {}],
      [{ estimateGoods:true, goodsRatio:{ 睫毛:33.3 }, renewalYearly:'charge' }, { ratio:{ 睫毛:33.3 }, charge:true }],
      [{ incomeBasis:'amount', includePlatform:false }, { basis:'amount', platform:false }],
      [{ incomeBasis:'amount', estimateGoods:true, goodsRatio:{ 睫毛:30, 假发:45 }, includeCompany:false, includeRenewals:false }, { basis:'amount', ratio:{ 睫毛:30, 假发:45 }, company:false, renewals:false }]
    ]) {
      const label = JSON.stringify(settings);
      const actual = await year(settings);
      const rows = expectedYear(many, options);
      Object.entries(rows).forEach(([key, list]) => assert.deepEqual(actual[key].map(value => value + 0), list.map(value => value + 0), `${label} 的 ${key}`));
      const zero = months.map(() => 0);
      const spent = [options.platform === false ? zero : platform, options.company === false ? zero : company, options.renewals === false ? zero : renewals(!options.charge)];
      assert.deepEqual([actual.platform, actual.company, actual.renewals], spent, `${label} 的开支`);
      const net = months.map((_, index) => rows.income[index] - rows.missing[index] - rows.goods[index] - rows.freight[index] - rows.fee[index] - spent[0][index] - spent[1][index] - spent[2][index]);
      assert.deepEqual(actual.net, net, `${label} 每个月的结余`);
      assert.equal(sum(actual.net), sum(net), `${label} 一年的结余`);
    }
    // 上一年只有 11、12 月的单，费用和续费也按那一年算；以后的月份不算。
    assert.equal(sum((await second.page.evaluate(() => profitYearData(2025).renewals))), sum(charges.filter(([from]) => from < '2026').map(([from, total, parts]) => Math.floor(total / parts) * (13 - Number(from.slice(5))))));
    assert.deepEqual(second.errors, []);
    console.log('PASS profit rules: the worked example to the cent, special orders, and a year recomputed another way.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
