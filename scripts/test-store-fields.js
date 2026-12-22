#!/usr/bin/env node
// 续费和费用两个存储共用的校验和事务（mac-app/store-fields.js）。
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { bounded, decimal, isoDate, validDate, transaction } = require('../mac-app/store-fields');

assert.equal(bounded('  一行\n两行 ', '名称', 20), '一行 两行');
assert.equal(bounded(undefined, '备注', 20, false), '');
assert.throws(() => bounded('\u0007', '名称', 20), { message:'名称无效', status:400 });
assert.throws(() => bounded('12345', '名称', 4), { message:'名称无效' });
assert.deepEqual([decimal(' 12.5 '), decimal(3), decimal('1e3'), decimal('0x10'), decimal(null)], [12.5, 3, NaN, NaN, NaN]);
assert.deepEqual(['2024-02-29', '2025-02-29', '1999-12-31', '2101-01-01', '', undefined].map(text => validDate(text)), [true, false, false, false, false, false]);
assert.equal(isoDate('2026-03-01', '日期', { max:'2026-03-01' }), '2026-03-01');
assert.throws(() => isoDate('2026-03-02', '日期', { max:'2026-03-01' }), { message:'日期无效' });

const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE t(n INTEGER UNIQUE)');
const rows = () => db.prepare('SELECT n FROM t ORDER BY n').all().map(row => row.n);
assert.equal(transaction(db, () => { db.exec('INSERT INTO t VALUES(1)'); return 'done'; }), 'done');
assert.throws(() => transaction(db, () => { db.exec('INSERT INTO t VALUES(2)'); throw new Error('stop'); }), { message:'stop' });
assert.deepEqual(rows(), [1], 'a failed write leaves nothing behind');
// SQLite ends the transaction itself on a full disk; OR ROLLBACK does the same here. The page must be told the first
// error, not 「cannot rollback - no transaction is active」, and the next write must still work.
assert.throws(() => transaction(db, () => db.exec('INSERT OR ROLLBACK INTO t VALUES(1)')), /UNIQUE constraint failed/);
transaction(db, () => db.exec('INSERT INTO t VALUES(3)'));
assert.deepEqual(rows(), [1, 3]);
console.log('Store fields test passed: text, amounts, dates, and a write that is undone as a whole and reports its first error.');
