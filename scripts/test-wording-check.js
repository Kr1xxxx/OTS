#!/usr/bin/env node
// 用词检查（npm run check 里的那一段）自己的测试：旧叫法在界面文字里要被拦下，注释和标了「用词检查放过」的地方放过。
const assert = require('node:assert/strict');
const { findOldWords, oldWords, allowMark } = require('./helpers/wording-check');

const words = hits => hits.map(hit => `${hit.line}:${hit.word}`);

assert.deepEqual(words(findOldWords("toast('物流单号已复制');")), ['1:物流单号']);
assert.deepEqual(words(findOldWords('<div class="x">客户资料提醒</div>')), ['1:客户资料']);
assert.deepEqual(words(findOldWords('const a = `${n} 张已收全款`;')), ['1:已收全款']);
// 新叫法、注释、没有引号的提示词行都不算。
assert.deepEqual(findOldWords("toast('运单号已复制');"), []);
assert.deepEqual(findOldWords("button.textContent = '补运单号';"), []);
assert.deepEqual(findOldWords('// 以前叫物流单号'), []);
assert.deepEqual(findOldWords('  * 回收站里的订单'), []);
assert.deepEqual(findOldWords('- 电话、邮编、订单号不是物流单号。'), []);
// 放过：标记写在上一行或同一行。
assert.deepEqual(findOldWords(`// ${allowMark}：客户原话\nconst re = '订单总额|合计';`), []);
assert.deepEqual(findOldWords(`const re = '订单总额|合计'; // ${allowMark}`), []);
// 标记只管紧挨着的下一行。
assert.deepEqual(words(findOldWords(`// ${allowMark}\nconst a = 1;\nconst re = '订单总额';`)), ['3:订单总额']);
// 每个旧叫法都有新叫法，而且新叫法本身不会被拦。
for (const [word, use] of oldWords) {
  assert.ok(use && use !== word, `${word} 没写新叫法`);
  assert.deepEqual(findOldWords(`toast('${use}');`), [], `新叫法「${use}」被当成了旧叫法`);
}

console.log('wording check tests passed');
