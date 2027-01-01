#!/usr/bin/env node
// INDEX.md 的检查（npm run check 里的那一段）自己的测试。
const assert = require('node:assert/strict');
const { findIndexProblems, maxLines } = require('./helpers/index-check');

const tracked = ['README.md', 'VERSION', 'docs/a.md', 'docs/deep/b.md', 'src/run.sh', '.github/workflows/ci.yml'];
const good = '`README.md`, `docs/`, `docs/deep/b.md`, `./src/run.sh`, [CI](.github/workflows/ci.yml)\n';

assert.deepEqual(findIndexProblems(good, tracked), []);
// 节名、命令、带空格的词、网址和接口不是路径。
assert.deepEqual(findIndexProblems(`${good}\`Rules that bite\`, \`npm run check\`, \`cargo clippy --all\`, \`/api/save\`, [x](https://example.com/a.md)`, tracked), []);
// 没提交的文件和文件夹，命令里的也算。
assert.match(findIndexProblems(`${good}\`docs/gone.md\``, tracked).join(), /docs\/gone\.md/);
assert.match(findIndexProblems(`${good}\`node src/gone.js --all\``, tracked).join(), /src\/gone\.js/);
assert.match(findIndexProblems(`${good}[说明](GONE.md)`, tracked).join(), /GONE\.md/);
assert.match(findIndexProblems(`${good}\`old/\``, tracked).join(), /old/);
// 根目录多了一个文件夹，索引没写。
assert.deepEqual(findIndexProblems(good, [...tracked, 'tools/x.js']), ['没写根目录的文件夹 tools/']);
// 行数：刚好可以，多一行不行。
const lines = count => good + '\n'.repeat(count - 1);
assert.deepEqual(findIndexProblems(lines(maxLines), tracked), []);
assert.equal(findIndexProblems(lines(maxLines + 1), tracked).length, 1);

console.log('index check tests passed');
