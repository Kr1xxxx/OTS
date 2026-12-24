#!/usr/bin/env node
// Mac App 原生窗口：左上角红黄绿按钮不能压在侧边栏导航上，按钮那一条能拖窗口；普通浏览器里侧边栏不变。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { h } = require('./helpers/board-page');

const html = fs.readFileSync(path.resolve(__dirname, '..', 'trade-order-system.html'), 'utf8');
// macOS 透明标题栏里红黄绿按钮：12px 圆，圆心约在 (20/40/60, 14)，最低点约 y=20。
const TRAFFIC_LIGHTS_BOTTOM = 20;
// 拖动区是原生注入的一段脚本，从 Swift 源码里取出来在页面里真跑一遍。
const swift = fs.readFileSync(path.resolve(__dirname, '..', 'mac-app/native/Sources/TradeOrderSystemNative/main.swift'), 'utf8');
const dragBridge = swift.match(/dragBridgeSource = """\n([\s\S]*?)\n\s*"""/)[1];

async function open(browser, theme, native) {
  const context = await browser.newContext({ viewport:{ width:1440, height:920 }, locale:'zh-CN', colorScheme:theme });
  const page = await context.newPage();
  await page.addInitScript(({ value, native }) => {
    try { localStorage.setItem('ots-theme', value); } catch (_) {}
    if (native) window.webkit = { messageHandlers: { appUpdate: { postMessage() {} } } };
  }, { value:theme, native });
  await page.route('**/*', route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/trade-order-system.html') return route.fulfill({ contentType:'text/html', body:html });
    if (pathname === '/api/data') return route.fulfill({ json:{ app:'trade-order-system', revision:1, data:{ orders:[], customers:{}, trashOrders:[], deletedOrders:[], demoCleared:true, demoCustomersCleared:true } } });
    return route.fulfill({ json:{} });
  });
  await page.goto('http://127.0.0.1:4173/trade-order-system.html');
  await page.waitForSelector('.sidebar .nav-item');
  return { context, page };
}

(async () => {
  const browser = await chromium.launch({ headless:true });
  try {
    for (const theme of ['light', 'dark']) {
      const native = await open(browser, theme, true);
      const box = await native.page.locator('.sidebar .nav').boundingBox();
      assert.ok(box.y >= TRAFFIC_LIGHTS_BOTTOM + 16, `${theme}: nav must clear the window buttons (top ${box.y})`);
      const strip = await native.page.evaluate(source => new Promise(resolve => {
        window.webkit.messageHandlers.windowDragRegions = { postMessage:body => resolve(body.regions.find(r => r.x === 0 && r.y === 0)) };
        (0, eval)(source);
      }), dragBridge);
      const firstItem = await native.page.locator('.sidebar .nav-item').first().boundingBox();
      assert.ok(strip && strip.height > TRAFFIC_LIGHTS_BOTTOM, `${theme}: the strip around the window buttons drags the window`);
      assert.ok(strip.height <= firstItem.y, `${theme}: the drag strip stops above the first nav button`);
      if (process.env.UI_SCREENSHOT) {
        await native.page.evaluate(() => {
          const lights = document.createElement('div');
          lights.style.cssText = 'position:fixed;left:14px;top:8px;display:flex;gap:8px;z-index:99999;pointer-events:none';
          for (const color of ['#ff5f57', '#febc2e', '#28c840']) {
            const dot = document.createElement('span');
            dot.style.cssText = `width:12px;height:12px;border-radius:50%;background:${color}`;
            lights.append(dot);
          }
          document.body.append(lights);
        });
        await h.quiet(native.page);
        await native.page.screenshot({ path:`${process.env.UI_SCREENSHOT}.${theme}.png`, clip:{ x:0, y:0, width:280, height:140 } });
      }
      await native.context.close();

      const web = await open(browser, theme, false);
      const plain = await web.page.locator('.sidebar .nav').boundingBox();
      assert.ok(plain.y < box.y, `${theme}: outside the native window the sidebar keeps its normal top padding`);
      await web.context.close();
    }
    console.log('Mac titlebar UI passed: in the native window the sidebar nav sits below the traffic-light buttons and the strip above it drags the window, light and dark.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
