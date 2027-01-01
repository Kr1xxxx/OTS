// INDEX.md 的检查，npm run check 里跑：写到的路径都已提交、根目录的文件夹都写到了、不超过 80 行。
// 路径写在反引号里，或写成 Markdown 链接；命令里的路径也查。反引号外面的路径、节名和命令名不查。
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const maxLines = 80;
// 带斜杠的，或者带后缀的文件名（README.md）；没有后缀的文件（VERSION）只有真的在根目录时才认得出来，不用查。
const looksLikePath = word => /^\.?[\w-][\w.-]*(?:\/[\w.-]+)*\/?$/.test(word) && (word.includes('/') || /\.[a-z]+$/i.test(word));

function indexPaths(text) {
  return [...text.matchAll(/`([^`\n]+)`|\]\(([^)\s]+)\)/g)]
    .flatMap(match => (match[1] || match[2]).split(/\s+/))
    .map(word => word.replace(/^\.\//, '').replace(/#.*$/, ''))
    .filter(looksLikePath);
}

// tracked：git ls-files 的结果。返回每个问题一句话。
function findIndexProblems(text, tracked) {
  const known = new Set(tracked);
  for (const file of tracked) {
    for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) known.add(dir);
  }
  const paths = [...new Set(indexPaths(text).map(word => word.replace(/\/$/, '')))];
  const folders = [...new Set(tracked.filter(file => file.includes('/')).map(file => file.split('/')[0]))];
  const lines = text.replace(/\n$/, '').split('\n').length;
  return [
    ...paths.filter(word => !known.has(word)).map(word => `写了 ${word}，但它没有提交（改名或删掉了？）`),
    ...folders.filter(folder => !paths.some(word => word === folder || word.startsWith(`${folder}/`))).map(folder => `没写根目录的文件夹 ${folder}/`),
    ...(lines > maxLines ? [`有 ${lines} 行，最多 ${maxLines} 行`] : [])
  ];
}

function checkIndex(root) {
  let tracked;
  try {
    tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean);
  } catch (_) {
    return []; // 不是 Git 检出（打包环境）：没有「已提交」可比。
  }
  return findIndexProblems(fs.readFileSync(path.join(root, 'INDEX.md'), 'utf8'), tracked);
}

module.exports = { findIndexProblems, checkIndex, maxLines };
