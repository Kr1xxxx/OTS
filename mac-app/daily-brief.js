// The daily brief to the Feishu group: when it goes out, and that it goes out once a day.
//
// The page writes the brief (it knows the rules for reminders, tasks and money) and hands over the coming days after
// every change; the plan stays in memory, so nothing goes out before a page has read the current data, and an old plan
// is never sent after a restart. This module looks at the clock, because the page's own timers slow down or stop while
// the window is closed. What it writes down, in daily-brief.json, is only what happened today: which day, sent or not.
const { httpError } = require('./http-error');
const { atomicWrite, readJson } = require('./file-store');

const minute = 60 * 1000;
// Feishu takes a second message with the same idempotency key for the first one, but only within an hour.
const sameKeyMs = 50 * minute;
const retryMs = 10 * minute;
// After these failures the message may have arrived all the same; after every other kind it certainly has not.
const unsureKinds = new Set(['timeout', 'generic']);
const generalFailure = '飞书服务暂时不可用';

function localDay(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
}
function localTime(date) {
  return [date.getHours(), date.getMinutes()].map(part => String(part).padStart(2, '0')).join(':');
}

const text = (value, max) => (typeof value === 'string' ? value : '').slice(0, max);
const list = (value, max) => (Array.isArray(value) ? value : []).slice(0, max);
function normalizePlan(body = {}) {
  if (!body || typeof body !== 'object' || body.on !== true) return null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time)) throw httpError(400, '简报的时间要写成 09:00 这样');
  return {
    time: body.time,
    briefs: list(body.briefs, 8).filter(brief => /^\d{4}-\d{2}-\d{2}$/.test(brief?.date)).map(brief => ({
      date: brief.date,
      title: text(brief.title, 100),
      rows: list(brief.rows, 10).map(row => ({
        icon: text(row?.icon, 8), title: text(row?.title, 100), amount: text(row?.amount, 100),
        lines: list(row?.lines, 10).map(line => text(line, 300)).filter(Boolean)
      }))
    }))
  };
}

function createDailyBrief({ file, canSend, send, now = () => new Date(), checkEveryMs = 20 * 1000 }) {
  let plan = null;
  let record = {};
  let sending = null;
  try { record = readJson(file) || {}; } catch (_) { /* no brief has gone out yet */ }

  function write(next) {
    record = next;
    atomicWrite(file, JSON.stringify(record));
  }
  const ofToday = at => (record.date === localDay(at) ? record : null);

  function due(at) {
    if (!plan || plan.time > localTime(at) || !canSend()) return null;
    const done = ofToday(at);
    if (done) {
      if (done.status === 'sent' || done.status === 'skipped') return null;
      if (at - new Date(done.at) < retryMs) return null;
      if (done.unsureSince && at - new Date(done.unsureSince) >= sameKeyMs) return null;
    }
    return plan.briefs.find(brief => brief.date === localDay(at)) || null;
  }

  async function check() {
    const at = now();
    const brief = due(at);
    if (!brief) return;
    const unsureBefore = ofToday(at)?.unsureSince || '';
    const entry = { date: brief.date, at: at.toISOString() };
    // Written down first: when the server stops halfway, or cannot write at all, the group does not get it twice.
    write({ ...entry, status: 'sending', unsureSince: unsureBefore || entry.at });
    let result;
    try {
      await send(brief);
      result = { ...entry, status: 'sent' };
    } catch (error) {
      const kind = error.larkKind || 'generic';
      result = {
        ...entry, status: 'failed', error: error.larkKind ? error.message : generalFailure,
        unsureSince: unsureBefore || (unsureKinds.has(kind) ? entry.at : '')
      };
    }
    write(result);
  }
  function run() {
    if (!sending) sending = check().catch(error => console.error(`Daily brief: ${error.message}`)).finally(() => { sending = null; });
    return sending;
  }
  setInterval(run, checkEveryMs).unref();

  return {
    // body: { on, time, briefs, changed }. changed: the switch or the time was just changed on the settings page. When
    // the new time has already passed today, the first one goes out tomorrow, not the moment he ticks the box.
    plan(body) {
      const next = normalizePlan(body);
      const at = now();
      if (body?.changed === true && next) {
        const done = ofToday(at);
        if (!done && next.time <= localTime(at)) write({ date: localDay(at), at: at.toISOString(), status: 'skipped' });
        if (done?.status === 'skipped' && next.time > localTime(at)) write({});
      }
      plan = next;
      run();
      return this.status();
    },
    // What happened today, for the settings page.
    status() {
      const done = ofToday(now()) || {};
      return { ok: true, status: done.status || '', at: done.at || '', error: done.error || '' };
    },
    run
  };
}

module.exports = { createDailyBrief };
