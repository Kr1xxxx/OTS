// Preloaded into every test process by scripts/run-tests.js (node --require), after settled-click.js.
//
// Why: a UI test that ran out of time on CI said "page.waitForFunction: Timeout 30000ms exceeded" and a line number,
// nothing else. On 2026-12-25 test-detail-drawer-draft-ui failed that way on macOS, once: it had clicked 「保存订单」 and
// 30 s later the order was not saved. Hundreds of runs elsewhere did not show it again, so nobody could tell a click
// that got lost from a save that hung, an error in the page or a page that stopped drawing.
//
// What: when a wait or a click gives up after 5 s or more, print what the page looks like at that moment, before the
// error reaches the test (which then closes the browser). scripts/run-tests.js shows a test's output only when it
// failed. Shorter limits are left alone: tests use them to see that something does not happen. While a test passes,
// nothing is added to its page.
const playwright = require('playwright');

const minWaitMs = Number(process.env.OTS_TIMEOUT_REPORT_MS || 5000);
const factories = playwright._connection?._objectFactories;
const makeFrame = factories?.get?.('Frame');
const reported = new WeakSet();
let patched = false;

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function within(ms, promise) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Runs in the page, and must not return a promise: stable-evaluate.js would wait for it frame by frame, and a page
// that no longer draws frames is one of the things to find out here. Only this page's own names are read, each if it exists.
function look() {
  const read = get => { try { return get(); } catch (_) { return undefined; } };
  const words = (value, max) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const tag = el => `${el.tagName.toLowerCase()}${el.getAttribute('id') ? `#${el.getAttribute('id')}` : ''}${el.getAttribute('name') ? `[name=${el.getAttribute('name')}]` : ''}`;
  const label = el => el?.tagName ? `${tag(el)} 「${words(el.textContent, 24)}」` : 'nothing';
  const all = (selector, show) => [...document.querySelectorAll(selector)].map(show);
  const released = read(() => uiLastPointer.at);
  // Frames are counted by the page itself; the test side reads the number a moment later.
  window.__otsFrames = 0;
  const tick = () => { window.__otsFrames += 1; if (window.__otsFrames < 1000) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  return {
    url:location.href,
    hidden:document.hidden,
    open:all('.modal-backdrop.open', el => el.id),
    toasts:all('#toast .toast-item', el => words(el.innerText, 120)),
    focus:label(document.activeElement),
    pressed:read(() => uiLastPress.el && `${label(uiLastPress.el)}, ${Math.round(performance.now() - uiLastPress.at)} ms ago`),
    released:released && `at ${released.map(Math.round).join(', ')}, where ${label(document.elementFromPoint(...released))} is now`,
    save:read(() => pendingSaveStatus()),
    saving:all('[data-saving], [data-morph], [inert]', el => [tag(el), el.dataset.saving && 'saving', el.dataset.morph, el.inert && 'inert'].filter(Boolean).join(' ')),
    fields:all('.modal-backdrop.open form', form => `${tag(form)} ${words(JSON.stringify(Object.fromEntries([...new FormData(form)].filter(([, value]) => typeof value === 'string' && value))), 600)}`)
  };
}

async function requestsWithoutAnswer(page) {
  const waiting = [];
  for (const request of await page.requests()) {
    if (request.failure()) { waiting.push(`${request.method()} ${request.url()}: ${request.failure().errorText}`); continue; }
    const answer = await Promise.race([request.response().catch(() => null), pause(50).then(() => 'none')]);
    if (answer === 'none') waiting.push(`${request.method()} ${request.url()}: no answer yet`);
  }
  return waiting;
}

async function describe(frame, what, error, condition) {
  const page = frame.page();
  const lines = [`[timeout-report] ${what} gave up (${String(error.message).split('\n')[0]}). The page at that moment:`];
  const add = (name, value) => {
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) return;
    lines.push(`  ${name}: ${Array.isArray(value) ? value.join(' | ') : typeof value === 'object' ? JSON.stringify(value) : value}`);
  };
  // Each part on its own: a page that hangs still leaves its errors and its requests to read.
  const part = async (name, ms, get) => {
    try { return await within(ms, get()); } catch (failure) { add(name, failure.message.split('\n')[0]); return undefined; }
  };
  if (condition) add('the awaited condition now', JSON.stringify(await part('the awaited condition now', 2000, () => frame.evaluate(...condition))));
  const seen = await part('page', 3000, () => frame.evaluate(look));
  await pause(300);
  add('frames drawn in 300 ms', await part('frames', 2000, () => frame.evaluate(() => window.__otsFrames)));
  Object.entries(seen || {}).forEach(([name, value]) => add(name, value));
  add('page errors', (await part('page errors', 2000, () => page.pageErrors()))?.map(item => item.message));
  add('requests', await part('requests', 8000, () => requestsWithoutAnswer(page)));
  return lines.join('\n');
}

function wrap(proto, name, conditionOf) {
  const original = proto[name];
  if (typeof original !== 'function' || original.__otsReports) return;
  async function reporting(...args) {
    const started = Date.now();
    try {
      return await original.apply(this, args);
    } catch (error) {
      if (error?.name === 'TimeoutError' && Date.now() - started >= minWaitMs && !reported.has(error)) {
        reported.add(error);
        console.error(await describe(this._frame || this, name, error, conditionOf?.(args)).catch(failure => `[timeout-report] ${name}: ${failure.message}`));
      }
      throw error;
    }
  }
  reporting.__otsReports = true;
  proto[name] = reporting;
}

if (typeof makeFrame === 'function') {
  factories.set('Frame', (...args) => {
    const frame = makeFrame(...args);
    if (!patched) {
      patched = true;
      const proto = Object.getPrototypeOf(frame);
      wrap(proto, 'waitForFunction', ([pageFunction, arg]) => [pageFunction, arg]);
      for (const name of ['waitForSelector', 'click', 'dblclick', 'tap', 'fill', 'hover', 'selectOption']) wrap(proto, name);
      wrap(Object.getPrototypeOf(frame.locator('body')), 'waitFor');
    }
    return frame;
  });
} else {
  // A Playwright update moved the internals: say so instead of silently testing without the report.
  console.warn('[timeout-report] Playwright internals changed; a test that runs out of time reports no page state');
}
