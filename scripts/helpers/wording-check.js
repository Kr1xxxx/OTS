// 用词检查：界面上的字照 docs/glossary.md，这里拦的是已经换掉、又没有别的意思的旧叫法。
// 只看字符串和标签里的字（和报告里数界面文字的做法一样），注释不看。
// 要留旧叫法的地方（认客户原话的正则、给 AI 的提示词）在它上一行或同一行写「用词检查放过」和原因。
const fs = require('node:fs');
const path = require('node:path');

// 旧叫法 → 现在的叫法。只收没有歧义的词：「付款」「新增」这类有正当用法，机器分不出来。
const oldWords = new Map([
  ['物流单号', '运单号'],
  ['补单号', '补运单号'],
  ['收清', '收齐'],
  ['已收全款', '已收齐'],
  ['已完成收款', '收款率'],
  ['客户主档', '客户档案'],
  ['客户资料', '客户档案'],
  ['回收站', '垃圾箱'],
  ['彻底删除', '永久删除'],
  ['订单总额', '订单额'],
  ['已付款金额', '已收'],
  ['部分已付', '部分收到'],
  ['最晚发出', '最晚发货日'],
  ['要求收到', '客户要求到货日'],
  ['本单备注', '订单备注'],
  ['本机服务', '软件后台'],
  ['本地服务', '软件后台'],
  ['本机数据服务', '软件后台'],
  ['本地数据服务', '软件后台'],
  ['设置 →', '设置 ›']
]);

const allowMark = '用词检查放过';
// 引号里带汉字的一段，或标签之间带汉字的一段。
const textPattern = /(['"`])((?:\\.|(?!\1)[^\\\n])*?[一-鿿](?:\\.|(?!\1)[^\\\n])*?)\1|>([^<>\n]*[一-鿿][^<>\n]*)</g;

function isCommentLine(trimmed) {
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('<!--');
}

// source 的每一处旧叫法：{ line, word, use, text }。
function findOldWords(source) {
  const found = [];
  const lines = String(source).split('\n');
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || isCommentLine(trimmed)) return;
    if (line.includes(allowMark) || (lines[index - 1] || '').includes(allowMark)) return;
    textPattern.lastIndex = 0;
    let match;
    while ((match = textPattern.exec(line))) {
      const text = match[2] || match[3] || '';
      for (const [word, use] of oldWords) {
        if (text.includes(word)) found.push({ line:index + 1, word, use, text:text.trim().slice(0, 80) });
      }
    }
  });
  return found;
}

// 要检查的文件：页面、mac-app 里随软件发出去的 .js、Mac 外壳的 Swift、Rust 后台。
function wordingFiles(root) {
  const files = ['trade-order-system.html'];
  const serverDir = path.join(root, 'mac-app');
  for (const name of fs.readdirSync(serverDir).sort()) if (name.endsWith('.js')) files.push(`mac-app/${name}`);
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes:true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) { if (entry.name !== '.build') walk(rel); } else if (/\.(swift|rs)$/.test(entry.name)) files.push(rel);
    }
  };
  for (const dir of ['mac-app/native', 'server-rs/src']) if (fs.existsSync(path.join(root, dir))) walk(dir);
  return files;
}

function checkWording(root) {
  const problems = [];
  for (const file of wordingFiles(root)) {
    for (const hit of findOldWords(fs.readFileSync(path.join(root, file), 'utf8'))) {
      problems.push(`${file}:${hit.line} 「${hit.word}」改叫「${hit.use}」（${hit.text}）`);
    }
  }
  return problems;
}

module.exports = { oldWords, allowMark, findOldWords, checkWording };
