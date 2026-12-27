#!/usr/bin/env node
// 「出 PI」在 Mac 上真的排成 PDF（只在 macOS 上跑）：页面排好的纸，用 App 自己的 PdfExport.swift 出一份，
// 再用 PDFKit 读回来，看张数、纸的大小、写了什么。存到哪的保存框要人点，这里不管。
// 用法：node scripts/smoke-test-pi-pdf.js [放 PDF 的文件夹]
/* global piSheets, piData, piDocument */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { launchBrowser, openBoard } = require('./helpers/board-page');

const root = path.join(__dirname, '..');
const company = {
  companyName:'Example Beauty Co., Ltd.', address:'No. 1 Example Road, Qingdao, China', email:'sales@example.com', phone:'+86 000 0000 0000', validDays:'15',
  paymentInfo:'Bank: Example Bank\nAccount no.: 0000 0000 0000', terms:'Balance before shipment.', logo:''
};
const order = {
  num:'K10106', client:'Crown & Curl', country:'🇬🇧 英国 United Kingdom', currency:'USD', amount:3660, paidAmount:0,
  items:Array.from({ length:36 }, (_, index) => ({ name:`Lash tray style ${index + 1}`, spec:'0.07 mm, C curl', qty:10, unit:'盒', unitPrice:10 }))
};

async function main() {
  if (process.platform !== 'darwin') {
    console.log('PI PDF check skipped (requires macOS).');
    return;
  }
  const out = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'ots-pi-')));
  fs.mkdirSync(out, { recursive:true });
  const browser = await launchBrowser();
  let paper;
  try {
    const { page } = await openBoard(browser, { orders:[] });
    paper = await page.evaluate(([order, company]) => {
      const sheets = piSheets(piData(order, { address:'12 Sample Street, Leeds' }, company, '2026-12-26'));
      return { html:piDocument(sheets), pages:sheets.length };
    }, [order, company]);
  } finally { await browser.close(); }
  assert.ok(paper.pages > 1, 'the sample needs more than one sheet');
  const html = path.join(out, 'pi.html');
  const tool = path.join(out, 'render-pdf');
  fs.writeFileSync(html, paper.html);
  // swiftc takes top-level code only from a file called main.swift.
  const main = path.join(out, 'main.swift');
  fs.copyFileSync(path.join(__dirname, 'helpers', 'render-pdf.swift'), main);
  execFileSync('swiftc', ['-swift-version', '6', '-o', tool, path.join(root, 'mac-app/native/Sources/TradeOrderSystemNative/PdfExport.swift'), main], { stdio:'inherit' });
  const sheets = JSON.parse(execFileSync(tool, [html, String(paper.pages), path.join(out, 'pi.pdf')], { encoding:'utf8', timeout:60000 }));
  assert.equal(sheets.length, paper.pages, 'one PDF page per sheet');
  sheets.forEach(sheet => assert.deepEqual([Math.round(sheet.width), Math.round(sheet.height)], [595, 842], 'every page is A4'));
  const text = sheets.map(sheet => sheet.text);
  assert.match(text[0], /PROFORMA INVOICE/);
  assert.match(text[0], /Crown & Curl/);
  assert.match(text[0], /Lash tray style 1\b/);
  assert.match(text.at(-1), /Lash tray style 36\b/, 'the last row is on the last page, not cut off');
  assert.match(text.at(-1), /\$3,660\.00 USD/);
  assert.match(text.at(-1), /Account no\.: 0000 0000 0000/);
  [html, tool, main].forEach(file => fs.rmSync(file));
  console.log(`PI PDF check passed: ${sheets.length} A4 pages in ${out}`);
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
