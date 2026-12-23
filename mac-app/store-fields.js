'use strict';

// What the renewals, costs and tasks stores share: checking the fields a page sends, dates, and one
// write transaction. Messages are for the page, so they are in Chinese.

function fail(message, status = 400) { const error = new Error(message); error.status = status; throw error; }
// Control characters (a pasted newline, a bell) never belong in a one-line label.
function stripControls(text) { return text.replace(/[\u0000-\u001f\u007f]+/g, ' '); }
function bounded(value, name, max, required = true) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' || value.length > max) fail(`${name}无效`);
  const text = stripControls(value).trim();
  if (required && !text) fail(`${name}无效`);
  return text;
}
// Amounts are numbers or plain decimal text: 0x10, 1e3 and the like are not prices.
function decimal(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(value)) return Number(value);
  return NaN;
}
function localDate(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
// Day 31 in a shorter month is that month's last day; anchorDay = the day to aim for when it is not the date's own.
function addMonths(text, months, anchorDay) {
  const [year, month, day] = text.split('-').map(Number);
  const index = month - 1 + months;
  const targetYear = year + Math.floor(index / 12);
  const targetMonth = index - Math.floor(index / 12) * 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(Math.min(anchorDay || day, lastDay)).padStart(2, '0')}`;
}
// Dates outside 2000 … 2100 are typing slips (a year typed as 0202 bills 21,889 times).
const minDate = '2000-01-01';
const maxDate = '2100-12-31';
function validDate(text, max = maxDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const date = match && new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Boolean(date) && date.toISOString().slice(0, 10) === text && text >= minDate && text <= max;
}
function isoDate(value, name, { max = maxDate } = {}) {
  const text = bounded(value, name, 10);
  if (!validDate(text, max)) fail(`${name}无效`);
  return text;
}
// Runs one write; anything thrown undoes all of it. SQLite may have ended the transaction itself (disk full): the
// rollback then fails too, and the first error is the one worth telling.
function transaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) { /* nothing was open any more */ }
    throw error;
  }
}

module.exports = { fail, bounded, decimal, localDate, addMonths, minDate, maxDate, validDate, isoDate, transaction };
