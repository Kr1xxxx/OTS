// What earlier releases left in a data folder (made by scripts/make-old-databases.js), for tests that open it with today's server.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const folder = path.join(__dirname, '..', 'fixtures', 'old-databases');
const oldVersions = () => fs.readdirSync(folder).filter(name => name.endsWith('.sql')).map(name => name.slice(0, -4)).sort((a, b) => a.localeCompare(b, 'en', { numeric:true }));

// Puts the database of `version` into the data folder `dir`, with the picture its first order shows.
function writeOldDatabase(dir, version) {
  const db = new DatabaseSync(path.join(dir, 'trade-order-system.sqlite'));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF; BEGIN; ${fs.readFileSync(path.join(folder, `${version}.sql`), 'utf8')} COMMIT`);
  db.close();
  fs.mkdirSync(path.join(dir, 'attachments/o1'), { recursive:true });
  fs.writeFileSync(path.join(dir, 'attachments/o1/pay.png'), 'pay-bytes');
}

module.exports = { folder, oldVersions, writeOldDatabase };
