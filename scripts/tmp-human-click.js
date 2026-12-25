// Temporary, not for main: every click in the UI tests holds the button for as long as a person does (the tests press and
// release within a millisecond), and the page says when a press and its release at the same point did not end in a click
// on the control that was pressed. Preloaded by tmp-human-click-run.js.
const playwright = require('playwright');

const hold = Number(process.env.HOLD_MS || 0);
const factories = playwright._connection?._objectFactories;
const makeFrame = factories.get('Frame'), makePage = factories.get('Page'), makeContext = factories.get('BrowserContext');
let frameDone = false, mouseDone = false;
factories.set('Frame', (...args) => {
  const frame = makeFrame(...args);
  if (!frameDone && hold) {
    frameDone = true;
    const proto = Object.getPrototypeOf(frame);
    for (const name of ['click', 'dblclick']) {
      const original = proto[name];
      proto[name] = function (selector, options = {}) { return original.call(this, selector, { delay:hold, ...options }); };
    }
  }
  return frame;
});
factories.set('Page', (...args) => {
  const page = makePage(...args);
  if (!mouseDone && hold) {
    mouseDone = true;
    const proto = Object.getPrototypeOf(page.mouse);
    const original = proto.click;
    proto.click = function (x, y, options = {}) { return original.call(this, x, y, { delay:hold, ...options }); };
  }
  return page;
});
function watch() {
  if (window.__lostWatch) return;
  window.__lostWatch = true;
  const control = el => el?.closest?.('button, a[href], label, input, select, textarea, summary, [role="button"], [role="option"], [role="menuitem"], [tabindex], [onclick], [data-page]') || el;
  const name = el => !el?.tagName ? String(el) : `${el.tagName.toLowerCase()}${el.getAttribute('id') ? '#' + el.getAttribute('id') : ''}${typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.') : ''}「${(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 20)}」`;
  let pressed = null;
  addEventListener('mousedown', e => {
    const el = control(e.target);
    pressed = { el, target:e.target, x:e.clientX, y:e.clientY, r:el.getBoundingClientRect?.(), at:performance.now(), words:name(el), inner:name(e.target), clicked:false };
  }, true);
  addEventListener('click', e => { if (pressed && pressed.el.contains?.(e.target)) pressed.clicked = true; }, true);
  addEventListener('mouseup', e => {
    const p = pressed;
    if (!p || Math.hypot(e.clientX - p.x, e.clientY - p.y) > 3 || e.button || e.ctrlKey) { pressed = null; return; }
    const over = document.elementFromPoint(e.clientX, e.clientY);
    // The click comes right after the release, in the same task or the next one.
    setTimeout(() => {
      if (pressed === p) pressed = null;
      if (p.clicked || p.el.disabled) return;
      const r = p.el.isConnected ? p.el.getBoundingClientRect() : null;
      const open = [...document.querySelectorAll('.modal-backdrop.open')].map(x => x.id).join(',');
      console.log(`[lost-click] pressed ${p.words} (on ${p.inner}${p.target.isConnected ? '' : ', which was replaced'}), no click ${Math.round(performance.now() - p.at)} ms later; released on ${name(over)}; ` +
        (r ? `it moved by ${Math.round(r.left - p.r.left)}, ${Math.round(r.top - p.r.top)}` : 'it is no longer in the page') + `; open: ${open || 'nothing'}; page: ${location.hash}`);
    }, 60);
  }, true);
}
factories.set('BrowserContext', (...args) => {
  const context = makeContext(...args);
  context.addInitScript(watch).catch(() => {});
  context.on('console', message => { if (message.text().startsWith('[lost-click]')) console.error(message.text()); });
  return context;
});
