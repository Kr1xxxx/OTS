#!/usr/bin/env node
// 「出 PI」：纸上写什么（金额、定金尾款、差额、有效期、没有明细的单）、排不下时怎么分页，
// 以及从抽屉点「出 PI」到交给 Mac 壳的整条路：没填抬头先带去填、保存后接着出、没保存的改动先存。
const assert = require('node:assert/strict');
const { launchBrowser, openBoard } = require('./helpers/board-page');

const order = {
  id:'pi1', num:'K10106', client:'Crown & Curl', country:'🇬🇧 英国 United Kingdom', currency:'USD', amount:1290, paidAmount:200,
  orderType:'定金订单', depositAmount:200, depositPercent:15.5, stage:'production', carrier:'DHL', logisticsStatus:'未发货',
  createdAt:'2026-11-20', orderMonth:'2026-11', updated:'2026-11-21 10:00', logs:[], productType:'睫毛', paymentChannel:'PayPal', owner:'未分配',
  shipments:[], attachments:[], customerRequiredDate:'2027-01-18', note:'内部备注：这位客户爱压价', orderDetail:'Lash trays × 200',
  payments:[{ id:'p1', amount:200, date:'2026-11-21', channel:'PayPal', note:'' }],
  items:[
    { name:'Lash trays <b>C</b>', spec:'0.07 mm', qty:200, unit:'盒', unitPrice:3.2 },
    { name:'Premade fans', spec:'', qty:150, unit:'packs', unitPrice:3.6 },
    { name:'Shipping', qty:1, unitPrice:110 }
  ]
};
const customer = { id:'c1', name:'Crown & Curl', contact:'Avery Example', address:'12 Sample Street, Leeds', email:'buyer6@example.com', phone:'+1 555 01006', country:'🇬🇧 英国 United Kingdom' };
const company = { companyName:'Example Beauty Co., Ltd.', address:'No. 1 Example Road', email:'sales@example.com', phone:'', validDays:'15', paymentInfo:'Bank: Example Bank', terms:'', logo:'' };

async function main() {
  const browser = await launchBrowser();
  try {
    const { page, store, errors, dialogs } = await openBoard(browser, { orders:[order], customers:{ 'Crown & Curl':customer } }, { port:47391 });
    let settings = { ...company, companyName:'' };
    let failSettings = false;
    const posted = [];
    await page.route('**/api/pi-settings', async route => {
      if (failSettings) return route.fulfill({ status:500, json:{ ok:false, message:'设置文件读不出来' } });
      if (route.request().method() === 'POST') {
        posted.push(route.request().postDataJSON());
        settings = { ...settings, ...posted.at(-1) };
      }
      return route.fulfill({ json:{ ok:true, settings } });
    });
    // 纸上的字：一行一行读出来。
    const paper = (change = {}, who = customer, firm = company) => page.evaluate(([order, who, firm]) => {
      const sheets = piSheets(piData(order, who, firm, '2026-12-26'));
      const host = document.createElement('div');
      host.innerHTML = sheets.join('');
      const text = el => el.textContent.replace(/\s+/g, ' ').trim();
      return {
        pages:sheets.length, text:text(host), meta:[...host.querySelectorAll('.pi-meta > div')].map(text), bold:host.querySelectorAll('td b').length,
        rows:[...host.querySelectorAll('tbody tr')].map(row => [...row.cells].map(text)),
        sum:[...host.querySelectorAll('.pi-sum > div')].map(row => [...row.children].map(text)),
        perPage:[...host.querySelectorAll('.pi-sheet')].map(sheet => [Boolean(sheet.querySelector('.pi-head')), sheet.querySelectorAll('tbody tr').length, Boolean(sheet.querySelector('.pi-sum')), Boolean(sheet.querySelector('.pi-terms')), text(sheet.querySelector('.pi-foot') || sheet).slice(-11)])
      };
    }, [{ ...order, ...change }, who, firm]);

    const full = await paper();
    assert.equal(full.pages, 1);
    assert.deepEqual(full.rows, [
      ['Lash trays <b>C</b>0.07 mm', '200 boxes', '$3.20', '$640.00'],
      ['Premade fans', '150 packs', '$3.60', '$540.00']
    ], 'shipping is not a row of its own among the goods');
    assert.equal(full.bold, 0, 'an item name is text, not markup');
    // 另一种算法核对：640 + 540 + 110 = 1290；1290 − 200 = 1090。
    assert.deepEqual(full.sum, [
      ['Subtotal', '$1,180.00'], ['Shipping', '$110.00'], ['Total', '$1,290.00 USD'],
      ['Deposit received · Nov 21, 2026', '−$200.00'], ['Balance due', '$1,090.00']
    ]);
    assert.match(full.text, /No\. K10106.*Date: Dec 26, 2026.*Valid until: Jan 10, 2027/);
    assert.equal(full.meta[0], 'BILL TOCrown & CurlAvery Example12 Sample Street, LeedsUnited Kingdombuyer6@example.com · +1 555 01006');
    assert.equal(full.meta[1], 'SHIPPINGDHLRequired by Jan 18, 2027');
    assert.doesNotMatch(full.text, /内部备注|undefined|null|NaN/, 'the note is for Krix, not for the customer');
    assert.doesNotMatch(full.text, /TERMS/, 'an empty setting leaves no empty heading');

    // 明细合计和订单金额不一样：总数照订单金额，差额单独一行。
    assert.deepEqual((await paper({ amount:1300 })).sum.slice(0, 4), [['Subtotal', '$1,180.00'], ['Shipping', '$110.00'], ['Other charges', '$10.00'], ['Total', '$1,300.00 USD']]);
    assert.deepEqual((await paper({ amount:1200 })).sum.slice(2, 4), [['Discount', '−$90.00'], ['Total', '$1,200.00 USD']]);
    // 有一项没填单价：不写合计和差额，那一格空着。
    const partial = await paper({ items:[order.items[0], { name:'Free samples', qty:1, unit:'盒' }] });
    assert.deepEqual(partial.sum[0], ['Total', '$1,290.00 USD']);
    assert.deepEqual(partial.rows[1], ['Free samples', '1 box', '', '']);
    // 这时运费留在明细里，不能从纸上消失。
    const partialShipping = await paper({ items:[order.items[0], { name:'Free samples', qty:1, unit:'盒' }, order.items[2]] });
    assert.deepEqual(partialShipping.rows.at(-1), ['Shipping', '1', '$110.00', '$110.00']);
    assert.deepEqual(partialShipping.sum[0], ['Total', '$1,290.00 USD']);
    // 补成的「以前的已收」日期是猜的，不写给客户。
    assert.deepEqual((await paper({ payments:[{ id:'legacy', legacy:true, amount:200, date:'2026-11-20' }] })).sum[3], ['Deposit received', '−$200.00']);
    // 付清了：没有欠款，也不再写有效期。
    const paid = await paper({ paidAmount:1290, payments:[{ id:'p1', amount:200, date:'2026-11-21' }, { id:'p2', amount:1090, date:'2026-12-20' }] });
    assert.deepEqual(paid.sum.slice(3), [['Payment received · Nov 21, 2026', '−$200.00'], ['Payment received · Dec 20, 2026', '−$1,090.00'], ['Balance due', '$0.00']]);
    assert.doesNotMatch(paid.text, /Valid until/);
    // 还没收钱：写要付的定金和剩下的。
    assert.deepEqual((await paper({ paidAmount:0, payments:[], depositAmount:387, depositPercent:30 })).sum.slice(3), [['Deposit (30%)', '$387.00'], ['Balance after deposit', '$903.00']]);
    // 没有明细：用「订单详情」那段字，加总数一行。
    const plain = await paper({ items:[], orderDetail:'Lash trays × 200\n\nLogo in gold', paidAmount:0, payments:[], depositAmount:0 });
    assert.deepEqual(plain.rows, [['Lash trays × 200'], ['Logo in gold']]);
    assert.deepEqual(plain.sum, [['Total', '$1,290.00 USD']]);
    assert.deepEqual((await paper({ items:[], orderDetail:'' })).rows, [['Order K10106']]);
    // 列表外的币种写代码；「其他」国家不写。
    const other = await paper({ currency:'AED', country:'🌐 其他 Other', items:[] }, {});
    assert.deepEqual(other.sum[0], ['Total', '1,290.00 AED']);
    assert.equal(other.meta[0], 'BILL TOCrown & Curl');

    // 分页：每一行都在、只出现一次，表头每张都有，抬头只在第一张，合计和收款信息在最后。
    const long = await paper({ items:Array.from({ length:60 }, (_, index) => ({ name:`Style ${index + 1}`, spec:index % 2 ? 'C curl' : '', qty:1, unit:'pcs', unitPrice:21.5 })) });
    assert.ok(long.pages >= 3, `60 rows need several sheets, got ${long.pages}`);
    assert.deepEqual(long.rows.map(row => row[0].replace('C curl', '')), Array.from({ length:60 }, (_, index) => `Style ${index + 1}`));
    assert.deepEqual(long.perPage.map(([head]) => head), long.perPage.map((_, index) => index === 0));
    assert.deepEqual([long.perPage.at(-1)[2], long.perPage.at(-1)[3]], [true, true]);
    assert.match(long.perPage[0][4], /Page 1 of \d/);
    // 每张纸上的东西都没有超出纸边。
    for (const count of [14, 15, 16, 17, 18, 19]) {
      const over = await page.evaluate(([order, firm, count]) => {
        const sheets = piSheets(piData({ ...order, items:Array.from({ length:count }, (_, index) => ({ name:`Style ${index}`, qty:1, unitPrice:1 })) }, {}, firm, '2026-12-26'));
        const frame = document.createElement('iframe');
        frame.style.cssText = 'width:595px;height:842px';
        document.body.append(frame);
        frame.contentDocument.write(piDocument(sheets));
        const bad = [...frame.contentDocument.querySelectorAll('.pi-sheet')].filter(sheet => [...sheet.children].some(el => !el.matches('.pi-foot') && el.offsetTop + el.offsetHeight > 802));
        frame.remove();
        return bad.length;
      }, [order, { ...company, terms:'Line\n'.repeat(12) }, count]);
      assert.equal(over, 0, `${count} rows: nothing runs into the bottom margin`);
    }
    assert.equal(await page.evaluate(() => piFileName({ num:'K1/2', client:'A: "B" \\ C' })), 'PI-K1 2-A B C.pdf');

    // ---- 抽屉里点「出 PI」 ----
    const open = () => page.evaluate(() => openOrderDetail('pi1', { tab:'info' }));
    await open();
    await page.click('#detailPiBtn');
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(el => el.textContent.includes('只能在 Mac 软件里出 PI')));
    await page.evaluate(() => { window.papers = []; window.webkit = { messageHandlers:{ savePdf:{ postMessage:message => window.papers.push(message) } } }; });

    // 没读出来：说清楚，不当成没填过。
    failSettings = true;
    await page.click('#detailPiBtn');
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(el => el.textContent.includes('PI 没有出成：设置文件读不出来')));
    await page.evaluate(() => openPiSettings());
    assert.equal(await page.locator('#piSettingsForm [type="submit"]').isDisabled(), true, 'an unread form cannot overwrite the saved settings');
    failSettings = false;

    // 没填抬头：带去设置，填完保存，提示里接着出这一张。
    await page.click('#detailPiBtn');
    await page.waitForFunction(() => document.activeElement?.id === 'piCompanyName');
    assert.equal(await page.locator('#orderDetailDrawer.open').count(), 0);
    await page.fill('#piValidDays', 'abc');
    await page.fill('#piCompanyName', company.companyName);
    await page.press('#piCompanyName', 'Enter');
    await page.waitForFunction(() => document.activeElement?.id === 'piValidDays');
    assert.equal(posted.length, 0, 'a wrong number of days is not saved');
    await page.fill('#piValidDays', '');
    await page.setInputFiles('#piLogoFile', { name:'logo.png', mimeType:'image/png', buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64') });
    await page.waitForSelector('#piLogoPreview:not([hidden])');
    await page.click('#piSettingsForm [type="submit"]');
    const again = page.locator('.toast', { hasText:'PI 抬头已保存' }).getByRole('button', { name:'接着出 PI' });
    await again.waitFor();
    assert.deepEqual(Object.keys(posted[0]).sort(), ['companyName', 'logo', 'validDays'], 'only what changed is sent');
    assert.match(posted[0].logo, /^data:image\/png;base64,/);
    // 藏着金额也照真数写在纸上。
    await page.evaluate(() => toggleAmountsHidden());
    await again.click();
    await page.waitForFunction(() => window.papers.length === 1);
    let paperSent = await page.evaluate(() => window.papers[0]);
    assert.equal(paperSent.name, 'PI-K10106-Crown & Curl.pdf');
    assert.equal(paperSent.pages, 1);
    assert.match(paperSent.html, /\$1,290\.00 USD/);
    assert.doesNotMatch(paperSent.html, /••|<script/);
    await page.evaluate(() => toggleAmountsHidden());
    // 还没存好之前不能再点；取消了能再出，不留提示。
    assert.equal(await page.locator('#detailPiBtn').isDisabled(), true);
    await page.evaluate(() => window.otsPdfDone({}));
    assert.equal(await page.locator('#detailPiBtn').isDisabled(), false);

    // 改了还没保存：先存上，再照新的出。
    const saves = store.saves;
    await page.click('[data-detail-tab-btn="payment"]');
    await page.fill('#orderDetailBody [data-dedit="amount"]', '1310');
    await page.click('#detailPiBtn');
    await page.waitForFunction(() => window.papers.length === 2);
    assert.equal(store.saves, saves + 1);
    assert.equal(store.current.data.orders[0].amount, 1310);
    paperSent = await page.evaluate(() => window.papers[1]);
    assert.match(paperSent.html, /\$1,310\.00 USD/);
    assert.match(paperSent.html, /Other charges/);
    await page.evaluate(() => window.otsPdfDone({ saved:true, name:'PI-K10106.pdf' }));
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(el => el.textContent.includes('PI 已存好：PI-K10106.pdf')));
    await page.click('#detailPiBtn');
    await page.waitForFunction(() => window.papers.length === 3);
    await page.evaluate(() => window.otsPdfDone({ error:'磁盘满了' }));
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(el => el.textContent.includes('PI 没有出成：磁盘满了')));

    // 金额还没填的单（草稿）：不出总数是 0 的 PI。
    await page.evaluate(() => { closeOrderDetail(); state.orders.push({ ...state.orders[0], id:'pi0', num:'K10107', isDraft:true, amount:0, paidAmount:0, payments:[] }); openOrderDetail('pi0'); });
    await page.click('#detailPiBtn');
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(el => el.textContent.includes('订单金额还没填，填好再出 PI')));
    assert.equal(await page.evaluate(() => window.papers.length), 3);
    assert.equal(await page.locator('#detailPiBtn').isDisabled(), false);

    // 标签多的单：上面一排按钮不压在标签上。
    await page.evaluate(() => { closeOrderDetail(); Object.assign(state.orders[0], { stage:'shipment', urgentOrder:true, partialShipment:true }); openOrderDetail('pi1'); });
    const [pills, buttons] = await page.evaluate(() => [document.getElementById('detailPills').lastElementChild.getBoundingClientRect().right, document.getElementById('detailCustomerBtn').getBoundingClientRect().left]);
    assert.equal(await page.locator('#detailPills .tag').count(), 3);
    assert.ok(pills <= buttons, `the tags end at ${pills}, the buttons start at ${buttons}`);

    // PI 的设置不进订单数据；已删除的单不出 PI。
    assert.doesNotMatch(JSON.stringify(store.current), /Example Beauty/);
    await page.evaluate(() => { closeOrderDetail(); state.deletedOrders = [{ ...state.orders[0], id:'gone', deletedAt:'2026-12-01 10:00' }]; openOrderDetail('gone'); });
    assert.equal(await page.locator('#detailPiBtn').isVisible(), false);
    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
    console.log('PI UI tests passed');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
