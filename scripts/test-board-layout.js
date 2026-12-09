const assert = require('node:assert/strict');
const { launchBrowser, openBoard, base, day } = require('./helpers/board-page');

// 看板布局用真实的 renderPipeline 卡片测：4 列表头结构和高度一致；所有卡片同高（加急、草稿、超长客户名、
// 有 / 没有待收、带运单号、部分发货、没有国旗、旧数据里还留着已去掉的「下一步」），多种宽度、浅色 / 深色都一样。
const orders = [
  { ...base, id:'q1', num:'K1', client:'Quote Deposit', amount:1000, paidAmount:0, depositAmount:300, orderType:'定金订单', stage:'quote', updated:`${day(1)} 09:01` },
  { ...base, id:'q2', num:'K2', client:'A Very Long Customer Name International Trading Company Limited', country:'', amount:1500, paidAmount:0, orderType:'全款订单', stage:'quote', updated:`${day(1)} 09:02` },
  { ...base, id:'d1', num:'K3', client:'Draft Buyer', amount:900, paidAmount:0, orderType:'定金订单', stage:'quote', isDraft:true, updated:`${day(1)} 09:03` },
  { ...base, id:'p1', num:'K4', client:'Prod Full', amount:1000, paidAmount:1000, orderType:'全款订单', stage:'production', updated:`${day(1)} 09:04` },
  { ...base, id:'p2', num:'K5', client:'Prod Urgent', amount:700, paidAmount:300, orderType:'定金订单', stage:'production', urgentOrder:true, next:'Old next step left in the data', updated:`${day(1)} 09:05` },
  { ...base, id:'b1', num:'K6', client:'Balance Co', amount:2000, paidAmount:600, depositAmount:600, orderType:'定金订单', stage:'balance', next:'Send PI', updated:`${day(1)} 09:06` },
  { ...base, id:'s1', num:'K7', client:'Ship Tracked', amount:1200, paidAmount:1200, orderType:'全款订单', stage:'shipment', logisticsStatus:'运输中', shippedAt:day(2), trackingNumber:'1234567890', carrier:'DHL', shipments:[{ id:'x1', trackingNumber:'1234567890', carrier:'DHL', status:'运输中', shippedAt:day(2) }], updated:`${day(1)} 09:07` },
  { ...base, id:'s2', num:'K8', client:'Ship Partial', amount:900, paidAmount:900, orderType:'全款订单', stage:'shipment', partialShipment:true, logisticsStatus:'已发货', shippedAt:day(2), trackingNumber:'1Z999AA10123456784', carrier:'UPS', shipments:[{ id:'x2', trackingNumber:'1Z999AA10123456784', carrier:'UPS', status:'已发货', shippedAt:day(2) }], updated:`${day(1)} 09:08` },
  { ...base, id:'s3', num:'K9', client:'Ship NoTrack', amount:900, paidAmount:900, orderType:'全款订单', stage:'shipment', logisticsStatus:'已发货', shippedAt:day(2), updated:`${day(1)} 09:09` }
];
// 一列 30 张：列表要能滚，最后一张能滚到。
const many = Array.from({ length:30 }, (_, i) => ({ ...base, id:`m${i}`, num:`M${i}`, client:`Many ${i}`, amount:100 + i, paidAmount:0, orderType:'全款订单', stage:'quote', updated:`${day(2)} 10:${String(i).padStart(2, '0')}` }));

// s3（已发货、没有运单号）的「补运单号」记成已处理：「今日待办」卡的副标题多一种类型就排到 228px 宽的边上
//（Chromium 223px 一行，WebKit 折成两行），指标卡高一行，下面量的「看板底边离窗口底边约 20」就不是默认状态了。
const doneTasks = { 'tracking-s3':{ at:`${day(1)} 09:10`, until:'' } };

const measure = page => page.evaluate(() => {
  const columns = [...document.querySelectorAll('#pipeline .board-column[data-stage]')];
  const cards = [...document.querySelectorAll('#pipeline .board-card[data-id]')];
  return {
    stages:columns.map(col => col.dataset.stage),
    titles:columns.map(col => col.querySelector('.board-column-title')?.textContent.trim() || ''),
    heads:columns.map(col => {
      const head = col.querySelector('.board-column-head');
      return { h:Math.round(head.getBoundingClientRect().height * 10) / 10, parts:[...head.querySelectorAll('.board-column-title, .board-column-meta, .board-column-sub')].length };
    }),
    columnHeights:columns.map(col => Math.round(col.getBoundingClientRect().height)),
    cards:cards.map(card => ({ id:card.dataset.id, h:Math.round(card.getBoundingClientRect().height * 10) / 10, text:card.textContent }))
  };
});

(async () => {
  const browser = await launchBrowser();
  try {
    for (const theme of ['light', 'dark']) {
      const { page, context, errors, dialogs } = await openBoard(browser, { orders:[...orders, ...many], doneTasks }, { theme });
      for (const width of [1440, 1294, 1100, 820, 390]) {
        await page.setViewportSize({ width, height:900 });
        await page.waitForFunction(w => window.innerWidth === w, width);
        const result = await measure(page);
        const label = `${theme}/${width}`;
        assert.deepEqual(result.stages, ['quote', 'production', 'balance', 'shipment'], `${label}: 看板列顺序不变`);
        // 「尾款」列 2026-11-09 改名「待发货」（key 还是 balance）。
        assert(result.titles[2].includes('待发货') && !result.titles.some(t => t.includes('尾款')), `${label}: 第 3 列叫「待发货」 ${JSON.stringify(result.titles)}`);
        assert.equal(new Set(result.heads.map(item => item.h)).size, 1, `${label}: 4 列表头高度不一致 ${JSON.stringify(result.heads)}`);
        assert(result.heads.every(item => item.parts === 3), `${label}: 每列表头都要有标题、数量金额、副标题`);
        assert.equal(new Set(result.columnHeights).size, 1, `${label}: 4 列高度不一致 ${result.columnHeights}`);
        const heights = result.cards.map(card => card.h);
        assert(Math.max(...heights) - Math.min(...heights) < 0.6, `${label}: 卡片不同高 ${JSON.stringify(result.cards.filter(card => Math.abs(card.h - heights[0]) >= 0.6))} vs ${heights[0]}`);
        // 「下一步」已去掉：旧单里留着的内容不上卡片，也没有「未设下一步」。
        assert(result.cards.every(card => !/Old next step|Send PI|下一步/.test(card.text)), `${label}: 卡片上还有「下一步」`);
        // 一列 30 张：能滚动，最后一张能滚到。
        const scroll = await page.evaluate(() => {
          const list = document.querySelector('#pipeline .board-column[data-stage="quote"] .board-card-list');
          list.scrollTop = list.scrollHeight;
          const last = list.lastElementChild.getBoundingClientRect();
          return { overflowing:list.scrollHeight > list.clientHeight, lastVisible:last.bottom <= list.getBoundingClientRect().bottom + 1 };
        });
        assert(scroll.overflowing, `${label}: 长列表必须能滚动`);
        assert(scroll.lastVisible, `${label}: 最后一张卡片滚不到`);
      }
      // 放不下四列（Mac App 最小窗口 + 120% 缩放 ≈ 917px 宽）：右侧渐隐，提示右边还有列；横向滚到底后换成左侧渐隐。
      await page.setViewportSize({ width:917, height:900 });
      await page.waitForFunction(() => window.innerWidth === 917);
      const boardMax = await page.evaluate(() => { const b = document.querySelector('.workspace-board'); b.scrollLeft = 0; return b.scrollWidth - b.clientWidth; });
      assert(boardMax > 0, `${theme}/917: 这个宽度下看板本来就放不下四列`);
      await page.waitForFunction(() => { const b = document.querySelector('.workspace-board'); return b.hasAttribute('data-more-right') && !b.hasAttribute('data-more-left'); });
      assert.notEqual(await page.evaluate(() => getComputedStyle(document.querySelector('.workspace-board')).maskImage), 'none', `${theme}/917: 右侧要有渐隐`);
      const headBox = await page.locator('#pipeline .board-column[data-stage="quote"] .board-column-head').boundingBox();
      await page.mouse.move(headBox.x + headBox.width / 2, headBox.y + headBox.height / 2);
      await page.mouse.wheel(boardMax + 50, 0);
      await page.waitForFunction(() => { const b = document.querySelector('.workspace-board'); return b.hasAttribute('data-more-left') && !b.hasAttribute('data-more-right'); });
      await page.setViewportSize({ width:1440, height:900 });
      await page.waitForFunction(() => { const b = document.querySelector('.workspace-board'); return !b.hasAttribute('data-more-left') && !b.hasAttribute('data-more-right'); });
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.workspace-board')).maskImage), 'none', `${theme}/1440: 四列放得下时不渐隐`);

      // 看板撑满第一屏：默认窗口（1440×920、90% 缩放 → 视口 1600×1022）列高 694（85% 时视口高 1082，列高 754），面板底边离视口底边约 20；
      // 1920×1080 的窗口（视口 2259×1271）封顶 920、四列一样高；矮窗口不低于 560。窄屏（≤820）走自己的高度，不受影响。
      const columnHeights = async (width, height) => {
        await page.setViewportSize({ width, height });
        await page.waitForFunction(([w, hh]) => window.innerWidth === w && window.innerHeight === hh, [width, height]);
        return page.evaluate(() => [...document.querySelectorAll('#pipeline .board-column[data-stage]')].map(col => col.getBoundingClientRect().height));
      };
      const defaultWindow = await columnHeights(1600, 1022);
      // 量底边之前先确认指标卡的副标题都是一行（两行时指标卡高 18px，那是另一种状态）。
      const subLines = await page.evaluate(() => [...document.querySelectorAll('.stats .stat-sub')].filter(el => el.getBoundingClientRect().height > 20).map(el => `${el.id}:${el.textContent}`));
      assert.deepEqual(subLines, [], `${theme}/1600×1022: 指标卡副标题折成了两行，夹具要改 ${subLines}`);
      assert(defaultWindow.every(v => Math.abs(v - 694) <= 2), `${theme}/1600×1022: 默认窗口列高 694 ${defaultWindow}`);
      // 底边量两种样式：原来的样子看得见的是看板白板，离窗口底边约 20；Day to Day（默认）没有白板、数字卡高 10px，
      // 看得见的是四列，列高公式不变，所以列底离窗口底边约 36（不出滚动条）。
      const bottomGaps = await page.evaluate(() => {
        const gaps = skin => {
          if (skin) document.documentElement.dataset.skin = skin;
          else delete document.documentElement.dataset.skin;
          window.scrollTo(0, 0);
          document.querySelector('.content')?.scrollTo?.(0, 0);
          return {
            panel:window.innerHeight - document.querySelector('.board-panel').getBoundingClientRect().bottom,
            column:window.innerHeight - document.querySelector('#pipeline .board-column[data-stage]').getBoundingClientRect().bottom
          };
        };
        const before = document.documentElement.dataset.skin;
        const result = { classic:gaps(''), day:gaps('day') };
        gaps(before);
        return result;
      });
      assert(bottomGaps.classic.panel >= 16 && bottomGaps.classic.panel <= 24, `${theme}/1600×1022 原来的样子: 看板面板底边离窗口底边 16 到 24 px，实际 ${bottomGaps.classic.panel}`);
      assert(bottomGaps.day.panel >= 0 && bottomGaps.day.column >= 28 && bottomGaps.day.column <= 44, `${theme}/1600×1022 Day to Day: 四列底边离窗口底边 28 到 44 px、不出滚动条，实际 ${JSON.stringify(bottomGaps.day)}`);
      assert((await columnHeights(1694, 1082)).every(v => Math.abs(v - 754) <= 2), `${theme}/1694×1082: 85% 时列高 754`);
      assert((await columnHeights(1694, 996)).every(v => Math.abs(v - 668) <= 2), `${theme}/1694×996: 最小窗口列高 668`);
      const bigWindow = await columnHeights(2259, 1271);
      assert(bigWindow.every(v => Math.abs(v - 920) <= 1), `${theme}/2259×1271: 大窗口四列都封顶 920 ${bigWindow}`);
      assert((await columnHeights(2560, 2000)).every(v => Math.abs(v - 920) <= 1), `${theme}/2560×2000: 列高封顶 920`);
      assert((await columnHeights(1440, 760)).every(v => Math.abs(v - 560) <= 1), `${theme}/1440×760: 矮窗口不低于 560`);
      assert.deepEqual(errors, []);
      assert.deepEqual(dialogs, [], '看板不能弹原生对话框');
      await context.close();
    }
    console.log('Board layout passed: real cards (urgent, draft, long name, due, tracking, partial) are the same height and the 4 column heads match at 1440/1294/1100/820/390, light and dark; long lists scroll; columns fill the first screen (694 in the default window, 560 to 920); a board that does not fit fades on the side with more columns.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
