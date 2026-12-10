#!/usr/bin/env node
// A page change puts the new page at the top, and puts it there again on the next frame and after 80
// and 240 ms while the page lays out. Those later passes used to undo whatever the user did in that
// quarter second: a scroll jumped back, a menu opened in that time was closed by the scroll the jump
// caused, and a press that began before the jump landed on whatever had moved under the pointer
// (tests that clicked right after a page change failed now and then for the same reason).
// Now the later passes stop as soon as the user scrolls, presses or types.
const assert = require('node:assert/strict');
const { launchBrowser, openBoard, h, base, day } = require('./helpers/board-page');

const orders = Array.from({ length:40 }, (_, index) => ({
  ...base, id:`o${index}`, num:`PI-${1000 + index}`, client:`Customer ${index}`, stage:'报价', amount:100 + index, paidAmount:0, createdAt:day(1 + index % 20)
}));
const scrollTop = page => page.evaluate(() => Math.round(document.scrollingElement.scrollTop));
// The passes of the last page change have all run (a series leaves pendingScrollResets when its last pass has run, however late the frame pass comes).
const passesDone = page => page.waitForFunction(() => pendingScrollResets.size === 0);

(async () => {
  const browser = await launchBrowser();
  try {
    const { page, errors, dialogs } = await openBoard(browser, { orders }, { height:700 });
    await passesDone(page);

    // Nothing done by the user: something that moves the page during those 240 ms is still put back.
    const moved = await page.evaluate(() => { setPage('customers'); document.scrollingElement.scrollTop = 300; return document.scrollingElement.scrollTop; });
    assert.equal(moved, 300, 'the customer page is tall enough to scroll in this test');
    await passesDone(page);
    assert.equal(await scrollTop(page), 0, 'a page change still ends at the top when the user did nothing');

    // The user turns the wheel right after switching page: the page stays where they scrolled to. (The wheel
    // itself may move a list under the pointer instead of the page, so the test moves the page directly.)
    await page.mouse.move(700, 400);
    await page.evaluate(() => setPage('dashboard'));
    await passesDone(page);
    // The wheel is sent from inside the page, in the same step as the page change. page.mouse.wheel resolves
    // before the page has handled the event, and on a busy machine the wheel arrived after the 80 ms pass had
    // put the page back to 0 (Linux and WebKit CI, 2026-11-20 and 2026-11-23) or, in WebKit, after all the
    // passes (262 ms), so the test failed or proved nothing on its own timing.
    await page.evaluate(() => {
      setPage('customers');
      document.elementFromPoint(700, 400).dispatchEvent(new WheelEvent('wheel', { bubbles:true, cancelable:true, clientX:700, clientY:400, deltaY:40 }));
      document.scrollingElement.scrollTop = 300;
    });
    // Proving the page is not put back: the late passes would come 80 and 240 ms after the page change.
    // (Waiting for pendingScrollResets to empty would not show it: the user's input empties it at once.)
    await h.waitPageTime(page, 320);
    assert.ok(await scrollTop(page) >= 300, 'a scroll right after a page change jumped back to the top');

    // The page also does not move by itself while the new page rises in. WebKit picks an element of the page
    // as its scroll anchor and, on a slow machine (WebKit CI after the glass cards of #218, 2026-12-09), followed
    // that element through the rise animation: the page crept up some 26 px a few hundred ms after the user had
    // scrolled. The entering page is not an anchor; shown here with a layout change above the view during the
    // entry, which moves the page in both engines when it is one (and does not need a slow machine).
    await page.evaluate(() => setPage('dashboard'));
    await passesDone(page);
    const crept = await page.evaluate(() => {
      setPage('customers');
      window.dispatchEvent(new WheelEvent('wheel', { bubbles:true }));
      document.scrollingElement.scrollTop = 300;
      const pageEl = document.querySelector('.page.active');
      const spacer = document.createElement('div');
      spacer.style.height = '100px';
      pageEl.prepend(spacer);
      const top = Math.round(document.scrollingElement.scrollTop);
      spacer.remove();
      return { entering:pageEl.classList.contains('page-enter'), top };
    });
    assert.equal(crept.entering, true, 'the customer page is still rising in when the layout changes');
    assert.equal(crept.top, 300, 'the page moved with its scroll anchor while it was rising in');

    // A press does the same: what is under the pointer when the button goes down is still there when it
    // comes up, whatever moves the page meanwhile.
    await page.evaluate(() => setPage('dashboard'));
    await passesDone(page);
    await page.evaluate(() => setPage('customers'));
    await page.mouse.down();
    await page.evaluate(() => { document.scrollingElement.scrollTop = 300; });
    await h.waitPageTime(page, 320); // past the 240 ms pass, as above
    await page.mouse.up();
    assert.equal(await scrollTop(page), 300, 'the page jumped under a pressed pointer');

    // A key does too (arrow keys and Page Down scroll the page).
    await page.evaluate(() => setPage('dashboard'));
    await passesDone(page);
    await page.evaluate(() => setPage('customers'));
    await page.keyboard.press('Shift');
    await page.evaluate(() => { document.scrollingElement.scrollTop = 300; });
    await h.waitPageTime(page, 320); // past the 240 ms pass, as above
    assert.equal(await scrollTop(page), 300, 'the page jumped after a key press');

    // Input that arrives before the page has heard its own hash change (a busy machine delivers the
    // press first): the hash change must not start the passes again.
    await page.evaluate(() => setPage('dashboard'));
    await passesDone(page);
    const order = await page.evaluate(() => {
      const seen = [];
      window.addEventListener('hashchange', () => seen.push('hashchange'), { once:true });
      setPage('customers');
      window.dispatchEvent(new PointerEvent('pointerdown', { bubbles:true }));
      seen.push('pointerdown');
      document.scrollingElement.scrollTop = 300;
      return new Promise(resolve => setTimeout(() => resolve(seen), 320)); // past the 240 ms pass, as above
    });
    assert.deepEqual(order, ['pointerdown', 'hashchange'], 'the press comes before the hash change in this case');
    assert.equal(await scrollTop(page), 300, 'the hash change of the page change put the page at the top after a press');

    // Going back in history is a page change like any other.
    await page.goBack();
    await page.waitForFunction(() => document.querySelector('.page.active')?.id === 'page-dashboard');
    await passesDone(page);

    // A slow first frame (WebKit CI drawing the dashboard, 2026-11-23 and 2026-12-09): the frame pass of a page
    // change runs after the 240 ms timer. Until it has run the series still counts as pending, so input after
    // the next page change stops it too. Frames are slowed to 300 ms here; a late pass used to put the page back at 0.
    await page.evaluate(() => {
      const raf = window.requestAnimationFrame;
      window.requestAnimationFrame = cb => { const id = setTimeout(() => raf(cb), 300); return id; };
      window.cancelAnimationFrame = id => clearTimeout(id);
      setPage('settings');
    });
    await passesDone(page);
    await page.evaluate(() => {
      setPage('customers');
      window.dispatchEvent(new WheelEvent('wheel', { bubbles:true }));
      document.scrollingElement.scrollTop = 300;
    });
    await h.waitPageTime(page, 450);
    assert.ok(await scrollTop(page) >= 300, 'a slow frame pass of the page change before jumped back to the top');

    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
    console.log('Page change scroll passed: the new page starts at the top; a scroll, press or key right after the change is not undone; history still changes page.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
