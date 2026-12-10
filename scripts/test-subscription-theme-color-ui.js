#!/usr/bin/env node
// 续费项的颜色跟着图标走：品牌图标用品牌色（纯黑的换成墨黑），上传的图片取图里最多的那种颜色，首字图标用这一项存的颜色；
// 编辑弹窗「样式」第一格「跟随图标」是默认，点别的色块就存 extra.colorPick，以后换图标也不变，点回第一格就又跟着图标。
// 列表行、票据卡、日历卡、编辑预览都用同一个颜色；浅色的品牌色在票据卡上仍被压暗，白字看得清。
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createSubscriptionStore } = require('../mac-app/subscription-store');
const { h } = require('./helpers/board-page');
const { html } = require('./helpers/page-source');

const now = new Date('2026-03-18T10:00:00+08:00');

// A 32×32 PNG: white background, a filled circle of `rgb`, a thin grey frame (what a real logo upload looks like).
function logoPng(rgb) {
  const size = 32;
  const rows = [];
  for (let y = 0; y < size; y += 1) {
    const row = [0];
    for (let x = 0; x < size; x += 1) {
      const inCircle = (x - 15.5) ** 2 + (y - 15.5) ** 2 < 11 ** 2;
      const frame = x === 0 || y === 0 || x === size - 1 || y === size - 1;
      row.push(...(inCircle ? rgb : frame ? [160, 160, 160] : [255, 255, 255]), 255);
    }
    rows.push(Buffer.from(row));
  }
  const table = Array.from({ length:256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const byte of buf) c = table[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
const near = (hex, rgb, label) => {
  const got = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  assert.ok(got.every((v, i) => Math.abs(v - rgb[i]) <= 6), `${label}: ${hex} should be close to rgb(${rgb})`);
};

(async () => {
  const store = createSubscriptionStore(new DatabaseSync(':memory:'));
  const red = `data:image/png;base64,${logoPng([214, 40, 57]).toString('base64')}`;
  store.save({ name:'Claude Pro', amount:20, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:'2026-02-20', category:'AI', color:'#7747ff' });
  store.save({ name:'ChatGPT Plus', amount:20, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:'2026-02-25', category:'AI', color:'#7747ff' });
  store.save({ name:'小鸡 VPS', amount:30, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-02-22', category:'VPS', color:'#0f9d8a' });
  store.save({ name:'Netflix', amount:30, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-02-28', category:'其他', color:'#2f6fde', extra:{ colorPick:true } });
  store.save({ name:'自家图床', amount:12, currency:'CNY', cycleUnit:'month', cycleCount:1, startDate:'2026-02-19', category:'云服务', color:'#7747ff', iconImage:red, extra:{ icon:'image' } });
  store.save({ name:'Hugging Face Pro', amount:9, currency:'USD', cycleUnit:'month', cycleCount:1, startDate:'2026-02-19', category:'AI', color:'#7747ff' });
  const errors = [];
  let orderSaves = 0;
  const browser = await chromium.launch({ headless:true });
  try {
    const context = await browser.newContext({ viewport:{ width:1440, height:920 }, timezoneId:'Asia/Shanghai', locale:'zh-CN' });
    const page = await context.newPage();
    await page.clock.setFixedTime(now);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
      if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
      if (pathname === '/api/save') { orderSaves += 1; return route.fulfill({ json:{ ok:true, revision:2 } }); }
      if (pathname.startsWith('/api/subscriptions')) {
        const body = request.postData() ? JSON.parse(request.postData()) : {};
        const result = pathname === '/api/subscriptions' ? store.list()
          : pathname === '/api/subscriptions/save' ? store.save(body.item)
          : pathname === '/api/subscriptions/options' ? store.setOptions(body) : store.setRate(body);
        return route.fulfill({ json:result });
      }
      return route.fulfill({ json:{ ok:true } });
    });
    // WebKit under Playwright also routes the page's own blob: addresses (the uploaded logo it is about to shrink);
    // the catch-all above would answer with JSON and the picture would fail to load (「这张图片读不出来」).
    await page.route(url => !/^https?:$/.test(url.protocol), route => route.continue());
    await page.goto('http://127.0.0.1:47999/trade-order-system.html#subscriptions');
    const rows = page.locator('#subsList .subs-row');
    await rows.first().waitFor();
    await h.quiet(page);
    const rowColor = name => rows.filter({ hasText:name }).first().evaluate(el => el.style.getPropertyValue('--c'));

    // ---- The list: each row's colour comes from its icon ----
    assert.equal(await rowColor('Claude Pro'), '#d97757', 'a brand icon gives its brand colour');
    assert.equal(await rowColor('ChatGPT Plus'), '#1f1f23', 'a pure black brand becomes 墨黑');
    assert.equal(await rowColor('小鸡 VPS'), '#0f9d8a', 'an initial has no logo: the stored colour');
    assert.equal(await rowColor('Netflix'), '#2f6fde', 'a picked colour wins over the brand');
    near(await rowColor('自家图床'), [214, 40, 57], 'an uploaded image gives its main colour (not the white background or grey frame)');
    assert.equal(await rowColor('Hugging Face Pro'), '#ffd21e');

    // ---- The ticket card: the next charge is 自家图床 (19th); its colour, white text still readable ----
    const hero = page.locator('#subsHero .subs-next, .subs-next').first();
    assert.match(await hero.locator('.subs-tk.front .subs-tk-n').innerText(), /自家图床|Hugging Face Pro/);
    const heroColor = await hero.evaluate(el => el.style.getPropertyValue('--c'));
    const frontName = await hero.locator('.subs-tk.front .subs-tk-n').innerText();
    assert.equal(heroColor, await rowColor(frontName), 'the ticket card uses the same colour as the row');

    // Pure functions: the dominant colour skips transparent, white and grey pixels; a black-only logo gives dark; a white one nothing.
    const picks = await page.evaluate(() => {
      const fill = (n, rgba) => Array.from({ length:n }, () => rgba).flat();
      return {
        mixed:subscriptionDominantColor(new Uint8ClampedArray([...fill(600, [255, 255, 255, 255]), ...fill(200, [0, 0, 0, 0]), ...fill(150, [20, 120, 230, 255]), ...fill(74, [230, 140, 20, 255])])),
        black:subscriptionDominantColor(new Uint8ClampedArray([...fill(700, [255, 255, 255, 255]), ...fill(300, [12, 12, 14, 255])])),
        white:subscriptionDominantColor(new Uint8ClampedArray(fill(1024, [250, 250, 250, 255]))),
        tone:[subscriptionThemeTone('#0F0F0F'), subscriptionThemeTone('#d97757'), subscriptionThemeTone('nope')]
      };
    });
    assert.equal(picks.mixed, '#1478e6');
    assert.equal(picks.black, '#0c0c0e');
    assert.equal(picks.white, '');
    assert.deepEqual(picks.tone, ['#1f1f23', '#d97757', '']);

    // A light brand colour on the ticket card: the base is pressed down so the white text on it stays readable.
    const base = await page.evaluate(() => subscriptionHeroBase(subscriptionThemeColor(subscriptionState.items.find(item => item.name === 'Hugging Face Pro'))));
    assert.ok(base.startsWith('rgb('), 'a yellow brand colour is pressed down on the ticket card');

    // ---- The editor: 跟随图标 is the default, a swatch sticks, back to 跟随图标 follows again ----
    const modal = page.locator('#subscriptionEditModal');
    const openEdit = async name => {
      const id = store.list().items.find(item => item.name === name).id;
      await page.locator(`#page-subscriptions [data-sub-edit="${id}"]`).click();
      await page.locator('#subscriptionEditModal.open').waitFor();
      await h.settle(page, '#subscriptionEditModal .subs-modal');
    };
    const previewColor = () => page.locator('#subscriptionPreview').evaluate(el => el.style.getPropertyValue('--c'));
    const pressed = () => modal.locator('#subscriptionColors [aria-pressed="true"]').evaluateAll(els => els.map(el => el.dataset.subColor));
    const saveEditor = async () => {
      await modal.locator('#subscriptionAmount').press('Enter');
      await page.waitForFunction(() => !document.getElementById('subscriptionEditModal').classList.contains('open'));
      await page.keyboard.press('Escape');
    };
    await openEdit('Claude Pro');
    assert.deepEqual(await pressed(), ['auto']);
    assert.equal(await page.locator('#subscriptionColorHint').innerText(), '跟着图标的颜色');
    assert.equal(await previewColor(), '#d97757');
    assert.equal(await modal.locator('[data-sub-color="auto"]').evaluate(el => el.style.getPropertyValue('--c')), '#d97757', 'the first swatch shows the logo colour');
    // Picking another brand in 图标 moves the colour with it.
    await modal.locator('select[name="subIconBrand"]').selectOption('perplexity');
    assert.equal(await previewColor(), '#1f6f78');
    await modal.locator('[data-sub-icon=""]').click();
    await modal.locator('[data-sub-color="#e0336f"]').click();
    assert.deepEqual(await pressed(), ['#e0336f']);
    assert.equal(await page.locator('#subscriptionColorHint').innerText(), '用自己选的颜色，换图标也不变');
    assert.equal(await previewColor(), '#e0336f');
    await modal.locator('select[name="subIconBrand"]').selectOption('perplexity');
    assert.equal(await previewColor(), '#e0336f', 'a picked colour stays when the icon changes');
    await modal.locator('[data-sub-icon=""]').click();
    await saveEditor();
    let saved = store.list().items.find(item => item.name === 'Claude Pro');
    assert.deepEqual([saved.color, saved.extra.colorPick], ['#e0336f', true]);
    assert.equal(await rowColor('Claude Pro'), '#e0336f');

    // Keyboard: ← from the first picked swatch to 跟随图标 (one Tab stop, arrows pick).
    await openEdit('Claude Pro');
    await modal.locator('[data-sub-color="#e0336f"]').focus();
    for (let i = 0; i < 8; i += 1) await page.keyboard.press('ArrowLeft');
    assert.deepEqual(await pressed(), ['auto']);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.subColor), 'auto');
    assert.equal(await page.locator('#subscriptionColorHint').innerText(), '跟着图标的颜色');
    await saveEditor();
    saved = store.list().items.find(item => item.name === 'Claude Pro');
    assert.equal(saved.extra.colorPick, undefined, '跟随图标 stores nothing');
    assert.equal(await rowColor('Claude Pro'), '#d97757');

    // An initial: 跟随图标 has nothing to follow and says so; the stored colour is shown.
    await openEdit('小鸡 VPS');
    assert.equal(await page.locator('#subscriptionColorHint').innerText(), '图标是首字，没有颜色可跟，先用这一项原来的颜色');
    assert.equal(await previewColor(), '#0f9d8a');
    // Uploading a logo: the colour follows the picture at once.
    await page.locator('#subscriptionIconFile').setInputFiles({ name:'logo.png', mimeType:'image/png', buffer:logoPng([30, 160, 90]) });
    // Wait for the upload to land (the preview shows the picture, or the editor says why not), then read the colour.
    await page.waitForFunction(() => document.querySelector('#subscriptionPreviewLogo img') || document.getElementById('subscriptionEditError').textContent);
    const uploaded = await page.evaluate(() => ({ error:document.getElementById('subscriptionEditError').textContent, hint:document.getElementById('subscriptionColorHint').textContent, cached:[...subscriptionImageColors.values()].map(String) }));
    assert.equal(uploaded.hint, '跟着图标的颜色', `the uploaded logo gives a colour: ${JSON.stringify(uploaded)}`);
    near(await previewColor(), [30, 160, 90], 'an uploaded logo');
    await saveEditor();
    near(await rowColor('小鸡 VPS'), [30, 160, 90], 'the row after saving an uploaded logo');
    assert.equal(store.list().items.find(item => item.name === '小鸡 VPS').color, '#0f9d8a', 'the stored colour is kept for when the logo goes');

    // ---- The calendar day cards use the same colour ----
    await page.locator('#navSubs [data-page="subs-calendar"]').click();
    await page.locator('#subsCalendar .subs-cal-cell').first().waitFor();
    await page.locator('[data-subs-cal-day="2026-03-20"]').click();
    assert.equal(await page.locator('.subs-cal-dc').first().evaluate(el => el.style.getPropertyValue('--c')), '#d97757');

    assert.equal(orderSaves, 0, 'renewal colours never go through the order save');
    assert.deepEqual(errors, []);
    console.log('Subscription theme colour UI test passed: brand, black brand, uploaded image, initial, picked colour, editor swatch and hint, keyboard, upload, calendar.');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
