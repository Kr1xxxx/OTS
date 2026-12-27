// Logging in to OTS with a company mailbox, through 来财 (laicrm.com, the company's cloud CRM).
//
// 来财 already logs in its desktop apps by mail: POST /api/device/code sends a 6-digit code to an active 来财
// member of the company, POST /api/device/login trades the code for a device token, and the computer shows
// up among the member's devices there (成员页 can revoke it). OTS uses the same door, so the token it keeps is
// the one a later sync with 来财 will use. OTS lets in fewer people than 来财 does: only the addresses whose
// SHA-256 is in allowedEmailHashes (the owner's choice, 2026-12-14: one mailbox for now). The repository is
// public and the owner does not want the company's mail domain readable in it or on the login page
// (2026-12-15), so the list holds hashes, and every refused address gets the same neutral sentence.
//
// Only the app the owner runs asks for a login (required, decided by server.js); tests and a server started
// by hand run without it. The token sits in secrets/ (0600) and stays until the person logs out or 来财 says it
// is no longer valid; without a network OTS opens as before. Whether 来财 still accepts it is asked once per
// start of the server (the first status call, in the background; a no counts from the next start), with HEAD /api/device/update/<file>: that route checks the
// token before anything else and writes nothing, so 401 or 403 means logged out or revoked, and anything else,
// a timeout included, leaves the login as it is.
const fs = require('fs');
const os = require('os');
const path = require('path');
const outbound = require('./outbound-http');
const { atomicWrite } = require('./file-store');

const crypto = require('crypto');

const allowedEmailHashes = Object.freeze(['637c78fa52342678257c00d3c3d256b2dc59ad5ebfb3f61995d98d40f70f4e6b']);
const defaultBaseUrl = 'https://laicrm.com/api/device/';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const deviceIdPattern = /^[0-9a-f-]{36}$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function loginError(status, message, details = {}) {
  const error = new Error(message);
  error.status = status;
  Object.assign(error, details);
  return error;
}

function emailHash(email) {
  return crypto.createHash('sha256').update(normEmail(email)).digest('hex');
}

// The address the page may ask a code for: '' when allowed, else the sentence to show. hashes: the allowed
// addresses' emailHash (tests and a server started by hand may pass their own).
function emailProblem(email, hashes = allowedEmailHashes) {
  if (!email) return '请填写公司邮箱';
  if (email.length > 254 || !emailPattern.test(email)) return '邮箱格式不对';
  if (!hashes.includes(emailHash(email))) return '这个邮箱不能登录';
  return '';
}

// 来财's answer to a code or login request, in words for the page.
function laicaiFailure(status, data = {}) {
  const retry = Number(data.retry_after_s);
  const wait = Number.isFinite(retry) && retry > 0 ? Math.ceil(retry / 60) : 0;
  switch (data.error) {
    case 'bad_email': return loginError(400, '邮箱格式不对');
    case 'bad_code': return loginError(400, '验证码不对或已过期，请再看一眼邮件，或重发一个');
    case 'disabled': return loginError(403, '这个账号在来财已停用，请在来财成员页恢复后再登录');
    case 'revoked': return loginError(403, '这台电脑在来财被停用了，请在来财成员页恢复后再登录');
    case 'locked': return loginError(429, String(data.message || '今天试错次数太多，请明天再登录'));
    case 'rate': case 'rate_limited':
      return loginError(429, wait ? `发得太频繁了，请 ${wait} 分钟后再试` : '发得太频繁了，请稍后再试');
    default:
      return loginError(502, `来财暂时没有回应（${status || '连不上'}），请稍后再试`);
  }
}

function readAppVersion(resourcesDir) {
  try {
    const plist = fs.readFileSync(path.join(resourcesDir, '..', 'Info.plist'), 'utf8');
    const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]{1,20})<\/string>/.exec(plist);
    return match ? match[1] : '';
  } catch (_) {
    return '';
  }
}

// file: where the login is kept; required: whether this server asks for one at all; baseUrl: 来财's device API
// (tests point it at a stand-in on loopback); request: requestJsonResponse(url, options) → {status, data};
// allowedEmails: plain addresses that replace the built-in list (tests, a server started by hand).
function createCompanyLogin({
  file, required, baseUrl = defaultBaseUrl, appVersion = '', deviceName = `OTS · ${os.hostname()}`,
  request = outbound.requestJsonResponse, allowedEmails = null
}) {
  const hashes = allowedEmails ? Object.freeze(allowedEmails.map(emailHash)) : allowedEmailHashes;
  const problemOf = email => emailProblem(email, hashes);
  const base = String(baseUrl).endsWith('/') ? String(baseUrl) : `${baseUrl}/`;
  let checked = false;
  let checking = null;
  // The login 来财 stopped accepting during this run: the file forgets it at once (the next start asks for a
  // code), but this run stays open until OTS restarts, so edits made since opening still save.
  let keptThisRun = null;

  function read() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object') return {};
      return {
        email: normEmail(raw.email),
        name: String(raw.name || '').slice(0, 40),
        deviceId: deviceIdPattern.test(raw.deviceId) ? raw.deviceId : '',
        token: tokenPattern.test(raw.token) ? raw.token : '',
        loggedInAt: String(raw.loggedInAt || '')
      };
    } catch (_) {
      return {};
    }
  }

  function write(record) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWrite(file, JSON.stringify(record, null, 2));
  }

  // Logged in: a token for an address that is still on the list (an address taken off it is logged out).
  function current() {
    const record = read();
    return record.token && !problemOf(record.email) ? record : keptThisRun;
  }

  function isOpen() {
    return !required || Boolean(current());
  }

  // Keeps the device id and the address (the next login reuses them), drops the token.
  function forget() {
    const record = read();
    if (!record.token) return;
    write({ ...record, token: '' });
  }

  function post(name, body, token = '') {
    return request(`${base}${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      timeout: 15000,
      deadline: 20000,
      body: JSON.stringify({ v: 1, ...body })
    });
  }

  async function stillValid(record) {
    let response;
    try {
      response = await request(`${base}update/latest-mac.yml`, {
        method: 'HEAD', headers: { Authorization: `Bearer ${record.token}` }, timeout: 8000, deadline: 10000
      });
    } catch (_) {
      return true;
    }
    return response.status !== 401 && response.status !== 403;
  }

  // {required, loggedIn, email, name}: no address is offered, the login page starts empty and names no domain
  // (owner, 2026-12-15). check: ask 来财 in the background, once per server start,
  // whether the token still counts (the page's first call does). The answer never waits for it, so a slow or
  // missing network does not hold up opening OTS; a revoked token logs out from the next start on.
  function status({ check = false } = {}) {
    const record = current();
    if (required && record && check && !checked && !checking) {
      checking = stillValid(record).then(valid => {
        checked = true;
        if (!valid && read().token === record.token) {
          keptThisRun = record;
          forget();
        }
      }).finally(() => { checking = null; });
    }
    return {
      required: Boolean(required),
      loggedIn: Boolean(record),
      email: record ? record.email : '',
      name: record ? record.name : ''
    };
  }

  async function requestCode(value) {
    const email = normEmail(value);
    const problem = problemOf(email);
    if (problem) throw loginError(400, problem);
    let response;
    try {
      response = await post('code', { email, platform: 'ots', device: { platform: 'ots' } });
    } catch (_) {
      throw loginError(502, '连不上来财，请检查网络后再试');
    }
    if (response.status !== 200 || !response.data || response.data.ok !== true) throw laicaiFailure(response.status, response.data);
    const resend = Number(response.data.resend_after_s);
    return { ok: true, email, resendAfterS: Number.isFinite(resend) && resend > 0 ? Math.min(resend, 600) : 60 };
  }

  async function verify(value, codeValue) {
    const email = normEmail(value);
    const problem = problemOf(email);
    if (problem) throw loginError(400, problem);
    const code = String(codeValue || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) throw loginError(400, '验证码是 6 位数字');
    const before = read();
    let response;
    try {
      response = await post('login', {
        email,
        code,
        platform: 'ots',
        device: { name: deviceName.slice(0, 40), app_version: String(appVersion || '').slice(0, 20), platform: 'ots' },
        ...(before.deviceId ? { device_id: before.deviceId } : {})
      });
    } catch (_) {
      throw loginError(502, '连不上来财，请检查网络后再试');
    }
    const data = response.data || {};
    if (response.status !== 200 || !tokenPattern.test(data.token) || !deviceIdPattern.test(data.device_id)) {
      throw laicaiFailure(response.status, data);
    }
    const name = String(data.user && data.user.name || '').slice(0, 40);
    write({ email, name, deviceId: data.device_id, token: data.token, loggedInAt: new Date().toISOString() });
    keptThisRun = null;
    checked = true;
    return { ok: true, loggedIn: true, email, name };
  }

  // Logs out here at once; telling 来财 is best effort (offline, the token simply stays unused there).
  async function logout() {
    const record = read();
    keptThisRun = null;
    forget();
    if (record.token) {
      try { await post('logout', {}, record.token); } catch (_) {}
    }
    return { ok: true, loggedIn: false };
  }

  // A request to 来财 in this Mac's name (the order sync, laicai-sync.js). The token is added here and never leaves
  // this module; without a login the answer is the one 来财 would give.
  async function authorized(name, options = {}) {
    const record = current();
    if (!record) return { status: 401, data: { error: 'login_required' } };
    return request(`${base}${name}`, {
      ...options, headers: { ...options.headers, Authorization: `Bearer ${record.token}`, 'x-ots-version': String(appVersion || '') }
    });
  }

  return { isOpen, status, requestCode, verify, logout, authorized };
}

module.exports = { createCompanyLogin, emailProblem, emailHash, readAppVersion, allowedEmailHashes };
