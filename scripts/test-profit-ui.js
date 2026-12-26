#!/usr/bin/env node
// 每单利润和「利润」页在页面上走一遍：抽屉里填货款、运费、实际手续费（边填边算、存进订单、清空等于没填、填错不存），
// 「利润」页的数字卡、表、没填货款的单、换年份、导出、费用没读出来，设置里的「利润算法」（没保存就能预览、填错不存、恢复默认要点保存），
// 续费的「不算进利润」，藏起金额。算法本身在 test-profit-rules.js。数全是编的。
const assert = require('node:assert/strict');
const { openProfit, order, k10106 } = require('./helpers/profit-page');

const squash = text => text.replace(/\s+/g, ' ').trim();
(async () => {
  const first = await openProfit({
    orders:[
      k10106,
      order('nogoods', { amount:1000, productType:'假发', paymentChannel:'阿里巴巴' }, [['2026-12-01', 400]]),
      order('last', { amount:500, createdAt:'2025-12-03', costGoods:1000 }, [['2025-12-05', 500, 'TT']]),
      order('quote', { amount:700, stage:'quote' })
    ],
    costs(store) {
      store.save({ book:'platform', item:{ kind:'base', name:'基础会员', amount:12000, startsOn:'2026-01-01', endsOn:'2026-12-31' } });
      store.save({ book:'company', item:{ kind:'salary', per:'month', name:'工资', amount:500, startsOn:'2026-11-01', endsOn:'2026-12-31' } });
    },
    subs:[{ name:'年付软件', amount:1200, cycleCount:12, startDate:'2026-10-10' }]
  });
  const { browser, page, store, errors } = first;
  const waitSaved = () => page.waitForFunction(() => !document.getElementById('detailSaveBtn').dataset.morph && !document.getElementById('orderDetailBody').dataset.saving && !uiDetailUnsaved());
  const stored = async id => {
    await page.evaluate(() => window.flushPendingSave());
    return store.data.orders.find(item => item.id === id);
  };
  const openDrawer = async id => {
    await page.evaluate(id => openOrderDetail(id, { tab:'payment' }), id);
    await page.waitForFunction(id => detailOrderId === id && document.getElementById('orderDetailDrawer').classList.contains('open'), id);
  };
  const figures = () => page.locator('[data-profit-figures] > div').evaluateAll(items => items.map(item => [item.children[0].textContent, item.children[1].textContent]));
  const field = name => page.locator(`#orderDetailBody [data-dedit="${name}"]`);
  const save = async () => { await page.evaluate(() => { uiDetailSave(); }); await waitSaved(); };
  const row = name => page.locator('#profitPage .cost-table tbody tr').evaluateAll((rows, name) => {
    const found = rows.find(item => item.cells[0].textContent.replace(/\s+/g, '').startsWith(name));
    return found && [...found.cells].slice(1).map(cell => cell.textContent.trim());
  }, name);
  try {
    // 1. 「利润」页：侧栏「数据与目标」里点进来，四张卡、每一行。
    await page.evaluate(() => setPage('amount'));
    await page.locator('#navInsights [data-page="profit"]').click();
    await page.waitForFunction(() => costState.loaded && subscriptionState.loaded && !document.querySelector('#profitPage .cost-bars').textContent.includes('—'));
    assert.equal(await page.locator('.page-title').innerText(), '利润');
    const cards = () => page.locator('#profitPage .cost-stat b').allTextContents();
    // 已收 1,416 + 7,739 + 2,840；货款 3,200、运费 260、手续费 407.08；开支 12,000 + 1,000 + 300；没填货款的 2,840 不进毛利。
    assert.deepEqual(await cards(), ['¥11,995', '¥3,867', '¥13,300', '-¥8,012']);
    assert.deepEqual((await row('毛利')).slice(10), ['¥815', '¥4,473', '¥5,288', '44.1%']);
    assert.deepEqual((await row('没填货款的单')).slice(10), ['—', '¥2,840', '¥2,840', '23.7%']);
    assert.deepEqual((await row('续费')).slice(8), ['—', '¥100', '¥100', '¥100', '¥300', '2.5%']);
    assert.deepEqual((await row('结余')).slice(9), ['-¥1,100', '-¥785', '¥2,873', '-¥8,012', '-66.8%']);
    assert.equal(await page.locator('#profitPage .profit-stack i.minus').count(), 11, '亏的月份往下画');

    // 没填货款的单：点开列出来，点一张直接到它的「收款」页。
    await page.locator('[data-profit-missing]').click();
    assert.deepEqual((await page.locator('.profit-missing-list button').allTextContents()).map(squash), ['NOGOODSDemo Buyer假发已收 ¥2,840']);
    await page.locator('[data-profit-order="nogoods"]').click();
    await page.waitForFunction(() => detailOrderId === 'nogoods');
    assert.equal(await page.locator('#orderDetailBody [data-detail-tab="payment"]').isVisible(), true);

    // 2. 抽屉：没填货款不出毛利；边填边算；没收齐标「预计」。
    assert.deepEqual(await figures(), [['手续费 · 阿里巴巴 2%', '¥142'], ['货款和运费', '没填货款'], ['毛利', '—']]);
    await field('costGoods').fill('3000');
    await field('costFreight').fill('200.5');
    assert.deepEqual(await figures(), [['手续费 · 阿里巴巴 2%', '¥142'], ['货款和运费', '¥3,201'], ['毛利 · 53% · 预计', '¥3,758']]);
    assert.match(await page.locator('[data-profit-hint]').innerText(), /还没收的 \$600 USD 先按这个月的汇率和 阿里巴巴 的费率估/);
    await save();
    let saved = await stored('nogoods');
    assert.deepEqual([saved.costGoods, saved.costFreight, saved.paidAmount, saved.payments.length], [3000, 200.5, 400, 1]);
    assert.match(saved.logs[0].text, /货款：.*3000/);
    assert.equal(await page.locator('[data-profit-missing]').count(), 0, '填好以后不再列出来');
    // 完整编辑、别的入口存这张单，货款和运费还在；复制出来的新单不带。
    assert.deepEqual(await page.evaluate(() => {
      const existing = state.orders.find(o => o.id === 'nogoods');
      const next = buildOrderFromFormData({ ...orderFormDataFromOrder(existing), note:'改备注' }, { existing, isDraft:false });
      return [next.costGoods, next.costFreight];
    }), [3000, 200.5]);
    // 填错不存；清空 = 没填（没有这个键），0 = 真的 0。
    await field('costGoods').fill('-5');
    await page.evaluate(() => { uiDetailSave(); });
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('货款要填 0 或以上的数字'));
    assert.equal((await stored('nogoods')).costGoods, 3000);
    await field('costGoods').fill('');
    await field('costFreight').fill('0');
    await save();
    saved = await stored('nogoods');
    assert.deepEqual(['costGoods' in saved, saved.costFreight], [false, 0]);

    // 实际手续费：改在那一笔收款上，已收不动；清空回到自动算。
    await openDrawer('k10106');
    assert.deepEqual(await figures(), [['手续费 · Stripe 4.4% + $0.30', '¥407'], ['货款和运费', '¥3,460'], ['毛利 · 58%', '¥5,288']]);
    assert.equal(await page.locator('[data-profit-fees]').isVisible(), false);
    await page.locator('[data-profit-fees-toggle]').click();
    const fee = page.locator('[data-pay-fee]').nth(1);
    assert.equal(await fee.getAttribute('placeholder'), '自动 342.65');
    await fee.fill('400');
    assert.deepEqual((await figures())[0], ['手续费 · 有改过的', '¥464']);
    await save();
    saved = await stored('k10106');
    assert.deepEqual([saved.payments.map(item => item.fee), saved.paidAmount], [[undefined, 400], 1290]);
    assert.equal(await page.locator('[data-profit-fees]').isVisible(), true, '有改过的就露着');
    await page.locator('[data-pay-fee]').nth(1).fill('');
    await save();
    assert.equal('fee' in (await stored('k10106')).payments[1], false);
    // 复制出来的新单不带成本。
    await page.locator('#detailDuplicateBtn').click();
    await page.waitForFunction(() => state.orders.length === 5 && document.getElementById('orderModal').classList.contains('open'));
    assert.deepEqual(await page.evaluate(() => ['costGoods' in state.orders[0], 'costFreight' in state.orders[0]]), [false, false]);
    await page.evaluate(() => { closeOrder(); feishuPendingCopies.clear(); state.orders = state.orders.slice(1); setPage('profit'); });

    // 3. 设置：没保存就按表单里的值预览；填错不存；保存后「利润」页跟着变；恢复默认要点保存才算。
    await page.locator('[data-profit-action="settings"]').click();
    const form = page.locator('#profitSettingsForm');
    const preview = page.locator('#profitPreviewValue');
    assert.equal(await preview.innerText(), '毛利 ¥4,473 · 结余 ¥2,873');
    await form.locator('[name="percent-Stripe"]').fill('0');
    await form.locator('[name="fixed-Stripe"]').fill('0');
    assert.equal(await preview.innerText(), '毛利 ¥4,815 · 结余 ¥3,215');
    assert.equal(await page.evaluate(() => state.profitSettings.feeRates.Stripe.percent), 4.4, '没保存');
    const pick = (name, value) => form.locator(`select[name="${name}"] + .binary-segment [data-binary-value="${value}"]`).click();
    await pick('estimateGoods', 'yes');
    await form.locator('[name="ratio-假发"]').fill('140');
    await form.locator('button[type="submit"]').click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('假发的货款占订单额百分之几'));
    assert.equal(await page.evaluate(() => state.profitSettings.estimateGoods), false);
    await form.locator('[name="ratio-假发"]').fill('50');
    await pick('includeCompany', 'no');
    await pick('renewalYearly', 'charge');
    await form.locator('button[type="submit"]').click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('利润算法已保存'));
    await page.evaluate(() => window.flushPendingSave());
    assert.deepEqual([store.data.profitSettings.estimateGoods, store.data.profitSettings.goodsRatio, store.data.profitSettings.feeRates.Stripe, store.data.profitSettings.includeCompany, store.data.profitSettings.renewalYearly], [true, { 假发:50 }, { percent:0, fixedUsd:0 }, false, 'charge']);
    await page.evaluate(() => setPage('profit'));
    assert.equal(await row('公司成本'), undefined, '选了不算就没有这一行');
    assert.deepEqual((await row('续费')).slice(9, 13), ['¥1,200', '—', '—', '¥1,200']);
    assert.match(await page.locator('.profit-notes').innerText(), /1 单的货款是按比例估的/);
    await page.evaluate(() => openSettingsAt('profit'));
    await page.locator('#profitResetBtn').click();
    assert.equal(await form.locator('[name="percent-Stripe"]').inputValue(), '4.4');
    assert.equal(await page.evaluate(() => state.profitSettings.feeRates.Stripe.percent), 0, '恢复默认只换表单');
    await form.locator('button[type="submit"]').click();
    await page.waitForFunction(() => state.profitSettings.feeRates.Stripe.percent === 4.4);
    assert.deepEqual(await page.evaluate(() => state.profitSettings), await page.evaluate(() => defaultProfitSettings()));

    // 按订单额：标题和占比的叫法跟着换。
    await page.evaluate(() => { state.profitSettings.incomeBasis = 'amount'; setPage('profit'); });
    assert.equal(await page.locator('#profitPage .cost-stat span').first().innerText(), '今年订单额');
    assert.equal((await row('订单额'))[10], '¥16,213', '两张 11 月下的单都在 11 月');
    await page.evaluate(() => { state.profitSettings.incomeBasis = 'paid'; renderProfitPage(); });

    // 4. 续费的「不算进利润」：存进这一项，利润里不再减它，设置里写有几项。
    await page.evaluate(() => { setPage('subscriptions'); openSubscriptionEditor(subscriptionState.items[0].id); });
    assert.equal(await page.locator('[name="subSkipProfit"]').isChecked(), false);
    await page.locator('.subs-skip').click();
    await page.evaluate(() => { saveSubscriptionDraft(); });
    await page.waitForFunction(() => subscriptionState.items[0].extra.skipProfit === true && !document.getElementById('subscriptionEditModal').classList.contains('open'));
    await page.evaluate(() => setPage('profit'));
    assert.equal((await row('续费'))[12], '¥0');
    await page.evaluate(() => openSettingsAt('profit'));
    assert.equal(await page.locator('[data-profit-skipped]').innerText(), '现在有 1 项。');

    // 5. 换年份、导出（到分，和页面同一份数）。
    await page.evaluate(() => { closeSubscriptionDetail({ restoreFocus:false }); setPage('profit'); });
    await page.locator('#profitPage [data-cost-year="-1"]').click();
    assert.equal((await row('已收'))[11], '¥3,450');
    assert.equal(await page.locator('#profitPage [data-cost-year="-1"]').isDisabled(), true);
    await page.locator('#profitPage [data-cost-year="1"]').click();
    await page.locator('[data-profit-action="export"]').click();
    for (let tries = 0; !store.exported.length && tries < 100; tries += 1) await page.waitForTimeout(50);
    const file = store.exported[0];
    assert.equal(file.name, '利润-2026.csv');
    const { text } = file;
    assert.match(text, /2026-11,1416,0,496\.12,40\.31,64\.43,815\.14,1000,500,0,-684\.86\r\n/);
    assert.match(text, /K10106,Demo Buyer,9155,3200,260,407\.08,5287\.92/);

    // 6. 藏起金额：页面、抽屉和设置里的预览都盖住。
    await page.locator('#amountsBtn').click();
    const shown = () => page.evaluate(() => [...document.querySelectorAll('#profitPage *, #orderDetailBody [data-detail-profit] *')].flatMap(el => [el.children.length ? '' : el.textContent, el.title, el.getAttribute('aria-label'), el.getAttribute('placeholder')]).join('\n').match(/[¥$]\s?-?\d[\d,.]*/g));
    await openDrawer('k10106');
    await page.evaluate(() => { const toggle = document.querySelector('[data-profit-fees-toggle]'); if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click(); });
    assert.equal(await shown(), null);
    assert.equal(await field('costGoods').evaluate(el => getComputedStyle(el).webkitTextSecurity), 'disc');
    await page.evaluate(() => { closeOrderDetail(); openSettingsAt('profit'); });
    assert.equal(await preview.innerText(), '毛利 •••• · 结余 ••••');
    await page.locator('#amountsBtn').click();
    assert.match(await preview.innerText(), /毛利 ¥/, '设置页上点小眼睛，预览马上跟着变');
    assert.deepEqual(errors, []);
    await first.context.close();

    // 发了货没收齐的单：利润页写明还有多少成本没减；在抽屉里把订单金额改成 0（钱不收了），成本就全部减掉。
    // 两个窗口改了同一样：冲突提示里写中文名和手续费，两边看得出差别；操作记录里 0 和没填分得开。
    const owing = await openProfit({ browser, orders:[k10106, order('never', { amount:900, costGoods:2000, stage:'done', createdAt:'2026-12-01' })] });
    await owing.page.evaluate(() => setPage('profit'));
    assert.match(await owing.page.locator('.profit-notes').innerText(), /1 单已发货但没收齐，还有 ¥2,000 的货款和运费没减/);
    await owing.page.evaluate(() => openOrderDetail('never', { tab:'payment' }));
    await owing.page.locator('#orderDetailBody [data-dedit="amount"]').fill('0');
    await owing.page.locator('#orderDetailBody [data-dedit="costFreight"]').fill('0');
    await owing.page.evaluate(() => { uiDetailSave(); });
    await owing.page.waitForFunction(() => state.orders.find(o => o.id === 'never').amount === 0);
    assert.match(await owing.page.evaluate(() => state.orders.find(o => o.id === 'never').logs[0].text), /运费：- → ¥0/);
    await owing.page.evaluate(() => { closeOrderDetail(); setPage('profit'); });
    assert.equal(await owing.page.locator('.profit-notes').isVisible(), false);
    assert.match(await owing.page.locator('#profitPage .cost-stat b').nth(1).innerText(), /¥5,867/, '3,867 + 2,000');
    assert.deepEqual(await owing.page.evaluate(() => {
      const base = state.orders.find(o => o.id === 'k10106');
      const wrap = item => ({ orders:[item], trashOrders:[], deletedOrders:[], customers:{} });
      const lines = (mine, theirs) => mergeMacStates(wrap(base), wrap(mine), wrap(theirs)).conflicts.map(macConflictLine);
      const fee = value => ({ ...base, payments:base.payments.map((item, index) => index ? { ...item, fee:value } : item) });
      return [...lines({ ...base, costGoods:1 }, { ...base, costGoods:2 }), ...lines(fee(10), fee(20))];
    }), ['订单 K10106 · 货款：那边「2」/ 你的「1」', '订单 K10106 · 收款记录：那边「11-21 200、12-26 1090（手续费 ¥20）」/ 你的「11-21 200、12-26 1090（手续费 ¥10）」']);
    assert.deepEqual(owing.errors, []);
    await owing.context.close();

    // 7. 费用没读出来：不写结余，说清楚是哪一份；不算费用和续费的话照样算。
    const second = await openProfit({ browser, fail:{ '/api/costs':true } });
    await second.page.evaluate(() => setPage('profit'));
    await second.page.waitForFunction(() => costState.error && subscriptionState.loaded);
    assert.deepEqual((await second.page.locator('#profitPage .cost-stat b').allTextContents()).slice(2), ['—', '—']);
    assert.match(await second.page.locator('#profitPage .cost-error').innerText(), /费用没读出来/);
    assert.equal(await second.page.locator('#profitPage .cost-bars').count(), 0);
    await second.page.evaluate(() => { Object.assign(state.profitSettings, { includePlatform:false, includeCompany:false }); renderProfitPage(); });
    assert.equal((await second.page.locator('#profitPage .cost-stat b').allTextContents())[3], '¥5,288');
    assert.deepEqual(second.errors, []);
    console.log('PASS profit UI: drawer, page, settings, renewals, export and hidden amounts.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
