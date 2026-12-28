const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { createWhatsAppStore, renameWhatsAppCustomer, renameWhatsAppCustomers, moveWhatsAppChats } = require('./whatsapp-store');
const { createAiUsageStore } = require('./ai-usage-store');
const { createSubscriptionStore } = require('./subscription-store');
const { createCostStore } = require('./cost-store');
const { createMyTaskStore } = require('./my-task-store');
const { readFeishuSettings, writeFeishuSettings } = require('./feishu-settings');
const { createAttachmentCopier } = require('./backup-attachments');
const { measureStorage } = require('./storage-usage');
const { ordersOf, compressedSuccessors, replacedOriginalUrls } = require('./attachment-cleanup');
const { createCarrierTracking, cleanTracking, detectCarrier } = require('./carrier-tracking');
const { httpError } = require('./http-error');
const { createFeishuNotifier, deliveryPublicFields, larkFailureText } = require('./feishu-notify');
const { createAiChat } = require('./ai-chat');
const { atomicWrite, readJson, verifyStorageMarker } = require('./file-store');
const { createRequestGuard, send, readJsonBody, validateFetchSite, requireJsonContentType } = require('./request-guard');
const { createAppSettings, aiSettingLimits, trackingSettingLimits, piSettingLimits, assertSettingFields, assertAutoRunTimes, maskSecret } = require('./app-settings');
const { createEcbRates } = require('./ecb-rates');
const { createUsdCnyRate } = require('./usd-cny-rate');
const { createTryCnyRate } = require('./try-cny-rate');
const { backupReasons, parseBackupName, isOtsBackupFile, timestamp, backupsToRotate } = require('./backup-names');
const { orderBuckets, payloadCounts, diffStateData } = require('./state-diff');
const { createTinify } = require('./tinify');
const { createInstanceLock } = require('./instance-lock');
const { createUiPrefs, pageWithPrefs } = require('./ui-prefs');
const { createDailyBrief } = require('./daily-brief');
const { validCustomerId, fillCustomerIds, addCustomerIdsOnce, customerRenamesById } = require('./customer-ids');
const { createCompanyLogin, readAppVersion } = require('./company-login');
const { createLaicaiSync } = require('./laicai-sync');

const appName = 'TradeOrderSystem';
const port = Number(process.env.TRADE_APP_PORT || 47828);
const bundledResourcesDir = path.join(__dirname, 'TradeOrderSystem.app', 'Contents', 'Resources');
// Bundled app first, then a local build, then the repository root so tests run on a clean checkout.
const resourcesDir = [__dirname, bundledResourcesDir, path.resolve(__dirname, '..')]
  .find(dir => fs.existsSync(path.join(dir, 'trade-order-system.html'))) || bundledResourcesDir;
const htmlFile = path.join(resourcesDir, 'trade-order-system.html');
const appUpdatedAt = fs.existsSync(htmlFile) ? fs.statSync(htmlFile).mtime.toISOString() : null;
const seedDataFile = path.join(resourcesDir, 'trade-order-data.json');
const supportDir = process.env.TRADE_APP_DATA_DIR || path.join(os.homedir(), 'Library', 'Application Support', appName);
// 备份目录可以改（比如 iCloud Drive），记在 backup-settings.json；目录不可用时这次会话退回默认目录并把原因带给前端。
const defaultBackupDir = path.join(supportDir, 'backups');
const backupSettingsFile = path.join(supportDir, 'backup-settings.json');
let backupDir = defaultBackupDir;
let backupDirError = '';
const attachmentsDir = path.join(supportDir, 'attachments');
const dataFile = path.join(supportDir, 'trade-order-data.json');
const databaseFile = path.join(supportDir, 'trade-order-system.sqlite');
const migrationArchiveDir = path.join(supportDir, 'migration-archive');
const backupMetaFile = path.join(supportDir, 'backup-meta.json');
const aiUsageStore = createAiUsageStore({ file:path.join(supportDir, 'ai-usage.json'), atomicWrite });
const secretsDir = path.join(supportDir, 'secrets');
const uiPrefs = createUiPrefs({ file:path.join(supportDir, 'ui-prefs.json') });
// 公司邮箱登录（经来财发验证码，见 company-login.js）：只有用户自己的 App（.app 里的 Node 跑这个服务）要登录；
// 测试和手动起的服务不要，TRADE_LOGIN_REQUIRED=1 / 0 可以强制打开或关掉。
const runningFromAppBundle = /\.app\/Contents\/Resources$/.test(resourcesDir)
  && process.execPath.startsWith(path.resolve(resourcesDir, '..', '..') + path.sep);
const laicaiUrl = String(process.env.TRADE_LAICAI_URL || '');
const companyLogin = createCompanyLogin({
  file:path.join(secretsDir, 'company-login.json'),
  required:process.env.TRADE_LOGIN_REQUIRED === '1' || (process.env.TRADE_LOGIN_REQUIRED !== '0' && runningFromAppBundle),
  ...(/^(https:\/\/|http:\/\/127\.0\.0\.1:\d+\/)/.test(laicaiUrl) ? { baseUrl:laicaiUrl } : {}),
  appVersion:readAppVersion(resourcesDir),
  // 测试和手动起的服务可以换一份能登录的邮箱名单（逗号分隔）；用户的 App 只认 company-login.js 里写死的那份。
  ...(!runningFromAppBundle && process.env.TRADE_LOGIN_ALLOWED_EMAILS
    ? { allowedEmails:process.env.TRADE_LOGIN_ALLOWED_EMAILS.split(',').map(value => value.trim()).filter(Boolean) } : {})
});
// 没登录时只放行这几个：登录页自己要用的，和界面偏好（主题、缩放，不是业务数据）。其余 /api/* 和附件图片一律 401 login_required。
const loginOpenPaths = new Set(['/api/login', '/api/login/code', '/api/login/verify', '/api/login/logout', '/api/ui-prefs']);
const storageMarkerFile = path.join(supportDir, 'sqlite-storage.json');
const migrationErrorFile = path.join(supportDir, 'migration-error.json');
const feishuSettingsFile = path.join(supportDir, 'feishu-settings.json');
// 每次用到时重新读本机配置（16 KB 以内的小文件）：设置页保存、或手改文件后不用重启 App。
function feishuConfig() { return readFeishuSettings(feishuSettingsFile); }
const apiToken = String(process.env.TRADE_API_TOKEN || crypto.randomBytes(32).toString('base64url'));
const instanceNonce = String(process.env.TRADE_INSTANCE_NONCE || crypto.randomBytes(24).toString('base64url'));
const { tokenMatches, requestIsAuthorized, requestHasPageSession, validateHost, validateOrigin, sessionCookieHeader, healthProof } = createRequestGuard({ port, apiToken });
const { optimizeAttachmentWithTinify } = createTinify({
  keyFile:path.join(secretsDir, 'tinypng-api-key'),
  endpoint:String(process.env.TRADE_TINIFY_ENDPOINT || 'https://api.tinify.com/shrink')
});
let database = null;
let storageMode = 'initializing';
let storageError = '';
let storageRevision = 0;
let integrityCache = null;
const integrityCacheMs = 5 * 60 * 1000;
const { sendOrderNotification, orderNotificationStatus, publicFeishuStatus, sendFeishuTestMessage, sendDailyBrief } = createFeishuNotifier({
  currentDatabase:() => database, feishuConfig, attachmentTargetFromUrl, resourcesDir
});
const dailyBrief = createDailyBrief({
  file:path.join(supportDir, 'daily-brief.json'),
  canSend:() => companyLogin.isOpen() && feishuConfig().configured,
  send:sendDailyBrief
});
const {
  readPiSettings, writePiSettings,
  readAiApiKey, migrateLegacyAiApiKey, publicAiSettings, readAiSettings, writeAiSettings,
  migrateLegacyTrackingSecrets, readTrackingSettings, writeTrackingSettings
} = createAppSettings({ supportDir, secretsDir, ensureStorage });
const { queryAiChat, checkAiApiStatus } = createAiChat({ readAiSettings, readAiApiKey:() => process.env.AI_API_KEY || readAiApiKey(), aiUsageStore });
// 订单和图片同步到来财（默认关着，见 laicai-sync.js）。环境变量只给测试用：保存后隔多久开始传、没网时隔多久再试。
const laicaiSync = createLaicaiSync({
  currentDatabase:() => storageMode === 'sqlite' ? database : null, send:companyLogin.authorized, imagePath:attachmentTargetFromUrl,
  ...(process.env.TRADE_LAICAI_SYNC_DELAY_MS ? { delayMs:Number(process.env.TRADE_LAICAI_SYNC_DELAY_MS), retryMs:[Number(process.env.TRADE_LAICAI_SYNC_DELAY_MS)] } : {})
});
const { checkDhlApiStatus, checkFedExApiStatus, queryDhlTracking, queryFedExTracking } = createCarrierTracking({ readTrackingSettings, writeTrackingSettings });

function loadBackupSettings() {
  backupDir = defaultBackupDir;
  backupDirError = '';
  if (!fs.existsSync(backupSettingsFile)) return;
  try {
    const saved = readJson(backupSettingsFile);
    const dir = String(saved?.backupDir || '').trim();
    if (dir && path.isAbsolute(dir)) backupDir = path.resolve(dir);
  } catch (error) {
    backupDirError = error.message || 'backup-settings.json unreadable';
  }
}
function prepareBackupDir() {
  if (backupDir !== defaultBackupDir) {
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      fs.accessSync(backupDir, fs.constants.W_OK);
      backupDirError = '';
    } catch (error) {
      backupDirError = error.message || '备份目录不可写';
      backupDir = defaultBackupDir;
    }
  }
  fs.mkdirSync(backupDir, { recursive: true });
}
function setBackupDir(input) {
  const dir = String(input || '').trim();
  if (!dir || dir === 'default') {
    try { fs.rmSync(backupSettingsFile, { force: true }); } catch (_) {}
    backupDir = defaultBackupDir;
    backupDirError = '';
    prepareBackupDir();
    return backupSummary();
  }
  if (!path.isAbsolute(dir)) throw httpError(400, '备份目录要用完整路径');
  const resolved = path.resolve(dir);
  const inside = (child, parent) => { const rel = path.relative(parent, child); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
  if (inside(resolved, attachmentsDir) || inside(supportDir, resolved)) throw httpError(400, '备份目录不能是数据目录本身或附件目录');
  try {
    fs.mkdirSync(resolved, { recursive: true });
    fs.accessSync(resolved, fs.constants.W_OK);
  } catch (error) {
    throw httpError(400, `备份目录不可写：${error.message}`);
  }
  atomicWrite(backupSettingsFile, JSON.stringify({ backupDir: resolved }, null, 2));
  backupDir = resolved;
  backupDirError = '';
  return backupSummary();
}
function chooseBackupFolder() {
  if (process.platform !== 'darwin') return Promise.reject(httpError(400, '请在 Mac App 内选择备份目录'));
  return new Promise((resolve, reject) => {
    const script = 'POSIX path of (choose folder with prompt "选择备份目录（建议选 iCloud Drive 或网盘里的文件夹）")';
    const child = spawn('/usr/bin/osascript', ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(httpError(408, '选择目录超时')); }, 180000);
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(httpError(500, error.message)); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        if (/-128|User canceled/i.test(err)) return resolve({ ok: false, cancelled: true });
        return reject(httpError(500, err.trim() || '选择目录失败'));
      }
      resolve({ ok: true, path: out.trim() });
    });
  });
}
// 导出表格（Excel、CSV）和 JSON：Mac App 的 WebKit 不处理网页下载（blob 链接被拦下，点了导出什么都没有），
// 由本地服务直接写进「下载」文件夹，再在访达里选中它。重名时加 (1)、(2)，不覆盖已有文件。
function exportDirectory() {
  return path.resolve(process.env.TRADE_EXPORT_DIR || path.join(os.homedir(), 'Downloads'));
}
function safeExportName(name = '') {
  const base = path.basename(String(name || '').replace(/\\/g, '/'))
    // 方向控制符（U+202E 等）能让访达把 a\u202Evsc.json 显示成 ajson.csv：一并去掉。
    .replace(/[\u0000-\u001f\u007f:*?"<>|\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/^[.\s]+/, '')
    .trim();
  // 按字节限长：macOS 文件名上限 255 字节，中文一个字 3 字节（以前按字符数，85 个中文字以上写盘时 500）。
  if (!/\.(csv|json|txt|xlsx)$/i.test(base) || Buffer.byteLength(base) > 200) throw httpError(400, '导出文件名不支持');
  return base;
}
// Excel 文件是 zip，页面用 base64 传；开头必须是 zip 的 PK\3\4，别的内容不写成 .xlsx。其他格式只收文字。
function exportContent(fileName, { text, base64 }) {
  if (!/\.xlsx$/i.test(fileName)) {
    if (typeof text !== 'string') throw httpError(400, '导出内容必须是文字');
    return text;
  }
  const bytes = Buffer.from(typeof base64 === 'string' ? base64 : '', 'base64');
  if (bytes.length < 4 || bytes.readUInt32BE(0) !== 0x504b0304) throw httpError(400, '导出内容不是 Excel 文件');
  return bytes;
}
function writeExportFile(body) {
  const fileName = safeExportName(body.name);
  const content = exportContent(fileName, body);
  const dir = exportDirectory();
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, -ext.length);
  let target = '';
  for (let index = 0; index < 1000 && !target; index += 1) {
    const candidate = path.join(dir, index ? `${stem} (${index})${ext}` : fileName);
    if (!fs.existsSync(candidate)) target = candidate;
  }
  if (!target) throw httpError(409, '下载文件夹里同名文件太多');
  try { atomicWrite(target, content); } catch (error) {
    // 错误里不带绝对路径和临时文件名，常见原因翻成中文。
    const friendly = friendlyStorageError(error, '「下载」文件夹');
    throw friendly === error ? httpError(500, '导出文件没有写成功') : friendly;
  }
  if (process.platform === 'darwin' && process.env.TRADE_EXPORT_NO_REVEAL !== '1') {
    openDetached(['-R', target]);
  }
  return { ok: true, path: target, name: path.basename(target) };
}
function ensureStorage() {
  loadBackupSettingsOnce();
  prepareBackupDir();
  fs.mkdirSync(attachmentsDir, { recursive: true });
  fs.mkdirSync(migrationArchiveDir, { recursive: true });
  fs.mkdirSync(secretsDir, { recursive: true });
  // 用户自选的备份目录不改它的权限（可能是共享网盘文件夹）。
  [supportDir, ...(backupDir === defaultBackupDir ? [backupDir] : []), attachmentsDir, migrationArchiveDir, secretsDir].forEach(dir => {
    try { fs.chmodSync(dir, 0o700); } catch (_) {}
  });
}

let backupSettingsLoaded = false;
function loadBackupSettingsOnce() {
  if (backupSettingsLoaded) return;
  backupSettingsLoaded = true;
  loadBackupSettings();
}

const entityStateKeys = new Set([...orderBuckets, 'customers', 'trackingLookups']);

function emptyDataPayload() {
  return {
    app: 'trade-order-system',
    version: 'sqlite-1',
    exportedAt: new Date().toISOString(),
    data: {
      orders: [],
      trashOrders: [],
      deletedOrders: [],
      customers: {},
      trackingLookups: []
    }
  };
}

// 附件的链接 / 文件地址：javascript:、vbscript:、file:、非图片的 data: 点开会在软件里执行或读本机文件，导入和接口写入时一律去掉。
// 普通备注（「发票在邮箱里」）和 http(s)、本机附件、图片地址照存；页面显示时还会再按 safeAttachmentHref 过一遍。
const unsafeAttachmentLinkPattern = /^[\s\u0000-\u001f]*(?:javascript|vbscript|file|data(?![\s\u0000-\u001f]*:[\s\u0000-\u001f]*image\/(?:png|jpe?g|webp|avif|gif)[;,]))[\s\u0000-\u001f]*:/i;
function stripUnsafeAttachmentLinks(order) {
  if (!order || typeof order !== 'object' || !Array.isArray(order.attachments)) return;
  order.attachments.forEach(item => {
    if (!item || typeof item !== 'object') return;
    ['link', 'fileUrl', 'thumbUrl'].forEach(key => {
      if (typeof item[key] === 'string' && unsafeAttachmentLinkPattern.test(item[key])) item[key] = '';
    });
  });
}

// 用 /usr/bin/open 打开文件夹 / 地址，不等它结束。spawn 失败（没有这个程序）只记一笔：以前没有 error 监听，整个服务会崩掉。
function openDetached(args) {
  const child = spawn('/usr/bin/open', args, { detached: true, stdio: 'ignore' });
  child.once('error', error => console.error(`open failed: ${error.code || error.message}`));
  child.unref();
}

function normalizeDataPayload(raw) {
  const wrapper = raw && raw.data && Array.isArray(raw.data.orders)
    ? raw
    : { app: 'trade-order-system', version: 'legacy', exportedAt: new Date().toISOString(), data: raw };
  const data = wrapper?.data;
  if (!data || !Array.isArray(data.orders)) throw httpError(400, '数据里没有订单列表（orders），没有保存');
  orderBuckets.forEach(key => {
    if (!Array.isArray(data[key])) data[key] = [];
  });
  if (!data.customers || typeof data.customers !== 'object' || Array.isArray(data.customers)) data.customers = {};
  if (!Array.isArray(data.trackingLookups)) data.trackingLookups = [];
  orderBuckets.forEach(key => data[key].forEach(stripUnsafeAttachmentLinks));
  return {
    app: String(wrapper.app || 'trade-order-system'),
    version: String(wrapper.version || 'sqlite-1'),
    exportedAt: String(wrapper.exportedAt || new Date().toISOString()),
    data
  };
}

function stateCounts(payload) {
  const data = normalizeDataPayload(payload).data;
  return {
    orders: data.orders.length,
    trashOrders: data.trashOrders.length,
    deletedOrders: data.deletedOrders.length,
    customers: Object.keys(data.customers).length,
    trackingLookups: data.trackingLookups.length
  };
}

function metadataValue(key, fallback = '') {
  if (!database) return fallback;
  const row = database.prepare('SELECT value FROM metadata WHERE key = ?').get(key);
  return row ? String(row.value) : fallback;
}

function setMetadata(key, value) {
  database.prepare(`
    INSERT INTO metadata(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(String(key), String(value));
}

function createDatabaseSchema() {
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      bucket TEXT NOT NULL CHECK(bucket IN ('orders','trashOrders','deletedOrders')),
      position INTEGER NOT NULL,
      num TEXT NOT NULL DEFAULT '',
      client TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '',
      order_month TEXT NOT NULL DEFAULT '',
      stage TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      paid_amount REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'USD',
      tracking_number TEXT NOT NULL DEFAULT '',
      carrier TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      data_json TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_unique_num ON orders(num) WHERE num <> '';
    CREATE INDEX IF NOT EXISTS idx_orders_bucket_position ON orders(bucket, position);
    CREATE INDEX IF NOT EXISTS idx_orders_client ON orders(client);
    CREATE INDEX IF NOT EXISTS idx_orders_month ON orders(order_month);
    CREATE INDEX IF NOT EXISTS idx_orders_stage ON orders(stage);
    CREATE INDEX IF NOT EXISTS idx_orders_tracking ON orders(tracking_number);

    CREATE TABLE IF NOT EXISTS customers (
      name TEXT PRIMARY KEY,
      country TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      contact TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);
    CREATE INDEX IF NOT EXISTS idx_customers_contact ON customers(contact);

    CREATE TABLE IF NOT EXISTS tracking_lookups (
      id TEXT PRIMARY KEY,
      position INTEGER NOT NULL,
      tracking_number TEXT NOT NULL DEFAULT '',
      carrier TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tracking_number ON tracking_lookups(tracking_number);

    -- Until V3.146 every save also copied each order's attachments and log lines into these two tables.
    -- Nothing ever read them: the order's own data_json is the record. An older version started on this
    -- database creates them again, empty, and carries on.
    DROP TABLE IF EXISTS order_attachments;
    DROP TABLE IF EXISTS order_logs;

    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      data_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notification_deliveries (
      order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      channel TEXT NOT NULL DEFAULT 'feishu_group',
      status TEXT NOT NULL CHECK(status IN ('sending','sent','failed')),
      idempotency_key TEXT NOT NULL,
      started_at TEXT NOT NULL DEFAULT '',
      sent_at TEXT NOT NULL DEFAULT '',
      message_id TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `);
  // error_kind：失败原因的类别（timeout = 可能已经发出）；sent_fields：发出时群里那条消息的字段，用来提示「发出后改过」。
  const deliveryColumns = new Set(database.prepare('PRAGMA table_info(notification_deliveries)').all().map(row => row.name));
  if (!deliveryColumns.has('error_kind')) database.exec("ALTER TABLE notification_deliveries ADD COLUMN error_kind TEXT NOT NULL DEFAULT ''");
  if (!deliveryColumns.has('sent_fields')) database.exec("ALTER TABLE notification_deliveries ADD COLUMN sent_fields TEXT NOT NULL DEFAULT ''");
}

// 金额列是 REAL NOT NULL：写不进去的值（"1,200"、"$500"、对象）是请求的错，回 422 并说出是哪张单的哪个字段，
// 页面不会把它当成临时故障每 3 秒重试。
function orderMoneyValue(order, field, label) {
  const raw = order?.[field];
  const value = Number(raw || 0);
  if (!Number.isFinite(value)) {
    const name = String(order?.num || order?.id || '').slice(0, 60) || '未编号订单';
    throw httpError(422, `订单 ${name} 的${label}（${field}）不是数字：${String(typeof raw === 'object' ? JSON.stringify(raw) : raw).slice(0, 40)}`, { publicDetails:{ orderNum:name, field } });
  }
  return value;
}
// customerInference:false（导入、恢复示例、撤销导入）：整份数据换掉时不按「删 1 加 1」或订单改名去猜客户改名，
// WhatsApp 聊天留在原来的名字上，不会挂到另一位客户名下。
function writeStateToDatabase(rawPayload, { migration = false, baseRevision, saveId = '', customerMoves: explicitMoves = [], customerDeletes = [], customerInference = true } = {}) {
  if (!database) throw new Error('SQLite database is not available');
  // 同一次保存的编号（页面重试时不变）：上一次其实已经写进去、只是响应在路上丢了，重试直接回那次的结果，
  // 不再拿旧版本号去比、得到 409，让只有一个窗口的人看到「另一个窗口刚保存过数据」。
  const requestSaveId = typeof saveId === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(saveId) ? saveId : '';
  const payload = normalizeDataPayload(rawPayload);
  const data = payload.data;
  const orderInsert = database.prepare(`
    INSERT INTO orders(
      id, bucket, position, num, client, country, order_month, stage,
      amount, paid_amount, currency, tracking_number, carrier, updated_at, data_json
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      bucket = excluded.bucket,
      position = excluded.position,
      num = excluded.num,
      client = excluded.client,
      country = excluded.country,
      order_month = excluded.order_month,
      stage = excluded.stage,
      amount = excluded.amount,
      paid_amount = excluded.paid_amount,
      currency = excluded.currency,
      tracking_number = excluded.tracking_number,
      carrier = excluded.carrier,
      updated_at = excluded.updated_at,
      data_json = excluded.data_json
  `);
  const customerInsert = database.prepare(`
    INSERT INTO customers(name, country, email, contact, updated_at, data_json) VALUES(?, ?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      country = excluded.country,
      email = excluded.email,
      contact = excluded.contact,
      updated_at = excluded.updated_at,
      data_json = excluded.data_json
  `);
  const lookupInsert = database.prepare(`
    INSERT INTO tracking_lookups(id, position, tracking_number, carrier, updated_at, data_json) VALUES(?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      position = excluded.position,
      tracking_number = excluded.tracking_number,
      carrier = excluded.carrier,
      updated_at = excluded.updated_at,
      data_json = excluded.data_json
  `);
  const appStateInsert = database.prepare(`
    INSERT INTO app_state(key, data_json) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET data_json = excluded.data_json
  `);
  const orderDelete = database.prepare('DELETE FROM orders WHERE id = ?');
  const customerDelete = database.prepare('DELETE FROM customers WHERE name = ?');
  const lookupDelete = database.prepare('DELETE FROM tracking_lookups WHERE id = ?');
  const appStateGet = database.prepare('SELECT data_json FROM app_state WHERE key = ?');
  const appStateDelete = database.prepare('DELETE FROM app_state WHERE key = ?');

  database.exec('BEGIN IMMEDIATE');
  try {
    const currentRevision = Number(metadataValue('revision', '0'));
    if (!migration && requestSaveId && metadataValue('last_save_id', '') === requestSaveId) {
      let previous = {};
      try { previous = JSON.parse(metadataValue('last_save_result', '{}')) || {}; } catch (_) { previous = {}; }
      // 恢复备份或迁移可能保留旧保存回执；只有回执仍对应当前版本才能确认重试成功。
      if (previous.revision === currentRevision) {
        database.exec('COMMIT');
        storageRevision = currentRevision;
        return { ...previous, duplicate: true };
      }
    }
    if (!migration) {
      const requestedRevision = Number(baseRevision);
      if (!Number.isSafeInteger(requestedRevision) || requestedRevision < 0) {
        throw httpError(428, 'baseRevision is required', { currentRevision });
      }
      if (requestedRevision !== currentRevision) {
        throw httpError(409, 'state revision conflict', { currentRevision });
      }
    }
    const nextRevision = currentRevision + 1;
    const existingOrders = new Map(database.prepare('SELECT id, bucket, position, num, client, data_json FROM orders').all().map(row => [row.id, row]));
    const desiredOrders = [];
    const desiredOrderIds = new Set();
    // Invalid state is a client error (422), not a server failure: the page must not retry it forever.
    const desiredNums = new Map();
    orderBuckets.forEach(bucket => {
      data[bucket].forEach((order, position) => {
        const id = String(order?.id || '').trim();
        if (!id) throw httpError(422, `${bucket} contains an order without id`);
        if (desiredOrderIds.has(id)) throw httpError(422, `duplicate order id: ${id}`);
        const num = String(order?.num || '');
        if (num && desiredNums.has(num)) {
          throw httpError(422, `订单号 ${num} 重复：两张订单用了同一个订单号（含垃圾箱和已删除订单），请改掉其中一个`, { publicDetails:{ duplicateNum:num } });
        }
        if (num) desiredNums.set(num, id);
        orderMoneyValue(order, 'amount', '金额');
        orderMoneyValue(order, 'paidAmount', '已收');
        desiredOrderIds.add(id);
        desiredOrders.push({ bucket, order, position, id });
      });
    });
    // The unique num index is checked row by row, so free numbers that are being
    // removed or reassigned before upserting; duplicates in the final state still fail.
    existingOrders.forEach((_, id) => {
      if (!desiredOrderIds.has(id)) orderDelete.run(id);
    });
    const orderNumClear = database.prepare("UPDATE orders SET num = '' WHERE id = ?");
    desiredOrders.forEach(({ order, id }) => {
      const previous = existingOrders.get(id);
      if (previous && previous.num && previous.num !== String(order.num || '')) orderNumClear.run(id);
    });
    desiredOrders.forEach(({ bucket, order, position, id }) => {
      const orderJson = JSON.stringify(order);
      const previous = existingOrders.get(id);
      const changed = !previous || previous.data_json !== orderJson || previous.bucket !== bucket || Number(previous.position) !== position;
      if (changed) {
        orderInsert.run(
          id,
          bucket,
          position,
          String(order.num || ''),
          String(order.client || ''),
          String(order.country || ''),
          String(order.orderMonth || ''),
          String(order.stage || ''),
          orderMoneyValue(order, 'amount', '金额'),
          orderMoneyValue(order, 'paidAmount', '已收'),
          String(order.currency || 'USD'),
          String(order.trackingNumber || ''),
          String(order.carrier || ''),
          String(order.updated || ''),
          orderJson
        );
      }
    });

    const existingCustomers = new Map(database.prepare('SELECT name, data_json FROM customers').all().map(row => [row.name, row.data_json]));
    const desiredCustomerNames = new Set();
    // 叫 __proto__ 的客户读回来时会写到对象原型上（凭空消失，下一次保存被删）：直接拒绝。
    if (Object.prototype.hasOwnProperty.call(data.customers, '__proto__')) throw httpError(422, '客户名称不可用：__proto__', { publicDetails:{ field:'customers' } });
    Object.entries(data.customers).forEach(([name, customer]) => {
      const record = customer && typeof customer === 'object' ? customer : {};
      const cleanName = String(name);
      const customerJson = JSON.stringify(record);
      desiredCustomerNames.add(cleanName);
      if (existingCustomers.get(cleanName) !== customerJson) {
        customerInsert.run(
          cleanName,
          String(record.country || ''),
          String(record.email || ''),
          String(record.contact || ''),
          String(record.updated || ''),
          customerJson
        );
      }
    });
    existingCustomers.forEach((_, name) => {
      if (!desiredCustomerNames.has(name)) customerDelete.run(name);
    });
    // A customer keeps its id when the name changes (customer-ids.js): the same id under another name is a
    // rename, whatever else the save holds, and the WhatsApp chats follow it.
    const storedProfiles = {};
    existingCustomers.forEach((json, name) => { Object.defineProperty(storedProfiles, name, { value:JSON.parse(json), enumerable:true }); });
    // A merge or its undo names its own move, down to the single chats: that one is not read a second time here.
    const requestedMoves = Array.isArray(explicitMoves) ? explicitMoves : [];
    const namedMoves = new Set(requestedMoves.map(move => String(move?.from || '')));
    const renamesById = customerRenamesById(storedProfiles, data.customers).filter(rename => !namedMoves.has(rename.from));
    const renamedFrom = new Set(renamesById.map(rename => rename.from));
    const renamedTo = new Set(renamesById.map(rename => rename.to));
    // What follows reads renames and merges out of the data for profiles without an id (saved by a version
    // from before ids): "old profile removed + its orders moved to a new name".
    const customerMoves = new Map();
    const orderClients = new Set();
    if (customerInference !== false) desiredOrders.forEach(({ order, id }) => {
      const from = existingOrders.get(id)?.client || '';
      const to = String(order.client || '');
      orderClients.add(to);
      if (!from || from === to || renamedFrom.has(from) || desiredCustomerNames.has(from) || !existingCustomers.has(from)) return;
      // Count every destination first, even if it has no profile: a split is never a single rename.
      if (!customerMoves.has(from)) customerMoves.set(from, new Set());
      customerMoves.get(from).add(to);
    });
    // A customer without orders renamed in the profile editor leaves no order move behind:
    // exactly one old name gone and exactly one new name added in the same save is that rename.
    // The page names deleted customers explicitly: their chats stay on the deleted name (undo or restore
    // re-attaches them) and are never guessed into a rename of a customer added in the same save.
    const deletedNames = new Set((Array.isArray(customerDeletes) ? customerDeletes : []).map(name => String(name || '')));
    const removedNames = [...existingCustomers.keys()].filter(name => !desiredCustomerNames.has(name) && !customerMoves.has(name) && !deletedNames.has(name) && !renamedFrom.has(name));
    // Pair only names left unexplained on both sides. A target already used by an order move or an explicit
    // merge cannot also identify an unrelated profile that disappeared without moving any orders.
    const claimedTargets = new Set([...renamedTo, ...requestedMoves.map(move => move?.to)]);
    for (const targets of customerMoves.values()) {
      for (const to of targets) claimedTargets.add(to);
    }
    const addedNames = [...desiredCustomerNames].filter(name => !existingCustomers.has(name) && !claimedTargets.has(name));
    if (customerInference !== false && removedNames.length === 1 && addedNames.length === 1) {
      customerMoves.set(removedNames[0], new Set([addedNames[0]]));
    }
    // Merges and their undo arrive as explicit moves: a merged customer without orders leaves no order
    // move behind, and the target already exists, so neither guess above would see it. An undo names the
    // exact chats the merge moved, so chats that were the target's own stay where they are.
    renameWhatsAppCustomers(database, renamesById);
    const movedChats = [];
    requestedMoves.forEach(move => {
      const from = String(move?.from || '');
      const to = String(move?.to || '');
      if (!from || !to || from === to || !desiredCustomerNames.has(to)) return;
      customerMoves.delete(from);
      const chats = Array.isArray(move.chats) ? move.chats : null;
      movedChats.push({ id:String(move.id || ''), from, to, chats:moveWhatsAppChats(database, from, to, chats) });
    });
    customerMoves.forEach((targets, from) => {
      if (targets.size !== 1 || deletedNames.has(from) || orderClients.has(from)) return;
      const [to] = targets;
      if (!desiredCustomerNames.has(to) || renamedTo.has(to)) return;
      // A move inferred from orders has the same limits as one inferred from profile names.
      // Stable ids have already been matched above; an order moving between two ids is not a rename.
      if (validCustomerId(storedProfiles[from]?.id) && validCustomerId(data.customers[to]?.id)) return;
      renameWhatsAppCustomer(database, from, to);
    });

    const existingLookups = new Map(database.prepare('SELECT id, position, data_json FROM tracking_lookups').all().map(row => [row.id, row]));
    const desiredLookupIds = new Set();
    data.trackingLookups.forEach((item, position) => {
      const id = String(item?.id || `lookup-${position}-${item?.trackingNumber || ''}`);
      const lookupJson = JSON.stringify(item || {});
      if (desiredLookupIds.has(id)) throw httpError(422, `物流查询记录 ID 重复：${id.slice(0, 80)}`, { publicDetails:{ field:'trackingLookups' } });
      desiredLookupIds.add(id);
      const previous = existingLookups.get(id);
      if (!previous || previous.data_json !== lookupJson || Number(previous.position) !== position) {
        lookupInsert.run(
          id,
          position,
          String(item?.trackingNumber || ''),
          String(item?.carrier || ''),
          String(item?.checkedAt || item?.updated || ''),
          lookupJson
        );
      }
    });
    existingLookups.forEach((_, id) => {
      if (!desiredLookupIds.has(id)) lookupDelete.run(id);
    });

    const desiredAppStateKeys = new Set();
    Object.entries(data).forEach(([key, value]) => {
      if (entityStateKeys.has(key)) return;
      desiredAppStateKeys.add(key);
      const nextJson = JSON.stringify(value);
      const existing = appStateGet.get(key);
      if (!existing || existing.data_json !== nextJson) appStateInsert.run(key, nextJson);
    });
    database.prepare('SELECT key FROM app_state').all().forEach(row => {
      if (!desiredAppStateKeys.has(row.key)) appStateDelete.run(row.key);
    });
    setMetadata('schema_version', '1');
    setMetadata('app', payload.app);
    setMetadata('payload_version', payload.version);
    setMetadata('exported_at', payload.exportedAt);
    setMetadata('revision', String(nextRevision));
    setMetadata('last_saved_at', new Date().toISOString());
    if (migration) setMetadata('migrated_at', new Date().toISOString());

    const expected = stateCounts(payload);
    const actual = {
      orders: Number(database.prepare("SELECT COUNT(*) AS count FROM orders WHERE bucket = 'orders'").get().count),
      trashOrders: Number(database.prepare("SELECT COUNT(*) AS count FROM orders WHERE bucket = 'trashOrders'").get().count),
      deletedOrders: Number(database.prepare("SELECT COUNT(*) AS count FROM orders WHERE bucket = 'deletedOrders'").get().count),
      customers: Number(database.prepare('SELECT COUNT(*) AS count FROM customers').get().count),
      trackingLookups: Number(database.prepare('SELECT COUNT(*) AS count FROM tracking_lookups').get().count)
    };
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      throw new Error(`SQLite verification failed: expected ${JSON.stringify(expected)}, actual ${JSON.stringify(actual)}`);
    }
    const result = { revision: nextRevision, counts: actual, ...(movedChats.length ? { movedChats } : {}) };
    if (!migration) {
      setMetadata('last_save_id', requestSaveId);
      setMetadata('last_save_result', requestSaveId ? JSON.stringify(result) : '');
    }
    database.exec('COMMIT');
    storageRevision = nextRevision;
    return result;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch (_) {}
    throw error;
  }
}

function readStateFromDatabase(db = database) {
  if (!db) throw new Error('SQLite database is not available');
  const data = {};
  db.prepare('SELECT key, data_json FROM app_state').all().forEach(row => {
    data[row.key] = JSON.parse(row.data_json);
  });
  orderBuckets.forEach(bucket => { data[bucket] = []; });
  db.prepare(`
    SELECT bucket, data_json FROM orders
    ORDER BY CASE bucket WHEN 'orders' THEN 0 WHEN 'trashOrders' THEN 1 ELSE 2 END, position
  `).all().forEach(row => {
    data[row.bucket].push(JSON.parse(row.data_json));
  });
  data.customers = {};
  db.prepare('SELECT name, data_json FROM customers ORDER BY name').all().forEach(row => {
    // 以前存进去的 __proto__ 客户读回来要是自己的键，不能改到原型上。
    Object.defineProperty(data.customers, row.name, { value:JSON.parse(row.data_json), enumerable:true, writable:true, configurable:true });
  });
  data.trackingLookups = db.prepare('SELECT data_json FROM tracking_lookups ORDER BY position').all().map(row => JSON.parse(row.data_json));
  let deliveryRows = [];
  try {
    deliveryRows = db.prepare(`
      SELECT *
      FROM notification_deliveries
    `).all();
  } catch (_) {}
  const deliveryByOrder = new Map(deliveryRows.map(row => [row.order_id, row]));
  const chatName = deliveryRows.length ? feishuConfig().chatName : '';
  orderBuckets.forEach(bucket => {
    data[bucket] = data[bucket].map(order => {
      const delivery = deliveryByOrder.get(order.id);
      if (!delivery) return order;
      return { ...order, feishuNotification: { requested: true, ...deliveryPublicFields(delivery, chatName) } };
    });
  });
  const meta = key => { try { const row = db.prepare('SELECT value FROM metadata WHERE key = ?').get(key); return row ? String(row.value) : ''; } catch (_) { return ''; } };
  return {
    app: meta('app') || 'trade-order-system',
    version: meta('payload_version') || 'sqlite-1',
    exportedAt: meta('exported_at') || new Date().toISOString(),
    data
  };
}

function databaseIntegrity() {
  if (!database) return { ok: false, message: storageError || 'SQLite unavailable' };
  const result = database.prepare('PRAGMA integrity_check').get();
  const message = String(result?.integrity_check || 'unknown');
  integrityCache = { ok: message === 'ok', message, checkedAt: Date.now() };
  return { ok: integrityCache.ok, message };
}

// A full integrity_check scans every page; health probes reuse a recent result.
function recentDatabaseIntegrity(maxAgeMs = integrityCacheMs) {
  if (!database) return { ok: false, message: storageError || 'SQLite unavailable' };
  if (integrityCache && Date.now() - integrityCache.checkedAt < maxAgeMs) {
    return { ok: integrityCache.ok, message: integrityCache.message };
  }
  return databaseIntegrity();
}

function databaseCounts() {
  const counts = { orders: 0, trashOrders: 0, deletedOrders: 0 };
  database.prepare('SELECT bucket, COUNT(*) AS count FROM orders GROUP BY bucket').all().forEach(row => {
    counts[row.bucket] = Number(row.count);
  });
  return {
    ...counts,
    customers: Number(database.prepare('SELECT COUNT(*) AS count FROM customers').get().count),
    trackingLookups: Number(database.prepare('SELECT COUNT(*) AS count FROM tracking_lookups').get().count)
  };
}

function archiveMigrationSource(sourceFile) {
  if (!sourceFile || !fs.existsSync(sourceFile)) return '';
  const target = path.join(migrationArchiveDir, `trade-order-data-before-sqlite-${timestamp()}.json`);
  fs.copyFileSync(sourceFile, target);
  try { fs.chmodSync(target, 0o600); } catch (_) {}
  return target;
}

function hasPriorSqliteEvidence() {
  if (fs.existsSync(storageMarkerFile)) return true;
  try {
    if (fs.readdirSync(backupDir).some(name => isOtsBackupFile(name, 'sqlite'))) return true;
    if (fs.readdirSync(migrationArchiveDir).some(name => name.endsWith('.json'))) return true;
    if (fs.readdirSync(supportDir).some(name => name.startsWith('trade-order-system.sqlite.failed-'))) return true;
  } catch (_) {}
  return false;
}

function writeStorageMarker() {
  const databaseId = metadataValue('database_id', '') || crypto.randomUUID();
  if (!metadataValue('database_id', '')) setMetadata('database_id', databaseId);
  const current = fs.existsSync(storageMarkerFile) ? (() => {
    try { return readJson(storageMarkerFile); } catch (_) { return {}; }
  })() : {};
  atomicWrite(storageMarkerFile, JSON.stringify({
    databaseId,
    initializedAt: current.initializedAt || new Date().toISOString(),
    lastOpenedAt: new Date().toISOString()
  }, null, 2));
}

function initializeStorage() {
  ensureStorage();
  try {
    finishRestoreJournal(pendingRestoreFile, false);
  } catch (error) {
    storageMode = 'error';
    storageError = `无法完成上次备份恢复：${error.message}`;
    return;
  }
  // A cleanup failure can leave old files beside an already committed, usable database.
  try { finishRestoreJournal(committedRestoreFile, true); }
  catch (error) { console.warn(`Restore cleanup will be retried: ${error.message}`); }
  const existed = fs.existsSync(databaseFile);
  if (!existed && hasPriorSqliteEvidence()) {
    storageMode = 'error';
    storageError = 'SQLite database is missing; automatic recovery from legacy JSON is disabled';
    try {
      // A first-run migration that failed leaves its reason here; show that instead of the generic message.
      const lastError = readJson(migrationErrorFile);
      if (lastError?.message) storageError = `${storageError} (last migration error: ${lastError.message})`;
    } catch (_) {}
    database = null;
    return;
  }
  try {
    database = new DatabaseSync(databaseFile);
    createDatabaseSchema();
    if (!metadataValue('initialized', '')) {
      let sourceFile = '';
      if (fs.existsSync(dataFile)) sourceFile = dataFile;
      else if (fs.existsSync(seedDataFile)) sourceFile = seedDataFile;
      const payload = normalizeDataPayload(sourceFile ? readJson(sourceFile) : emptyDataPayload());
      fillCustomerIds(payload.data);
      const result = writeStateToDatabase(payload, { migration: true });
      // Archive only after the data is in SQLite: a copy left behind by a failed migration would count as
      // "prior SQLite evidence" and block the retry on the next launch.
      const archive = sourceFile === dataFile ? archiveMigrationSource(sourceFile) : '';
      setMetadata('initialized', '1');
      setMetadata('migration_source', sourceFile || 'empty');
      setMetadata('migration_archive', archive || '');
      setMetadata('migration_counts', JSON.stringify(result.counts));
    }
    const integrity = databaseIntegrity();
    if (!integrity.ok) throw new Error(`SQLite integrity check failed: ${integrity.message}`);
    verifyStorageMarker(storageMarkerFile, metadataValue('database_id'));
    writeStorageMarker();
    storageRevision = Number(metadataValue('revision', '0'));
    storageMode = 'sqlite';
    storageError = '';
    try { fs.chmodSync(databaseFile, 0o600); } catch (_) {}
    giveCustomersIds();
  } catch (error) {
    storageError = error.message || String(error);
    const initialized = (() => { try { return Boolean(metadataValue('initialized', '')); } catch (_) { return false; } })();
    try { database?.close(); } catch (_) {}
    database = null;
    if (!existed && fs.existsSync(databaseFile)) {
      if (initialized) {
        try { fs.renameSync(databaseFile, `${databaseFile}.failed-${timestamp()}`); } catch (_) {}
      } else {
        // The migration never completed, so nothing in this file is worth keeping. Removing it lets the
        // next launch retry from the legacy JSON instead of treating the failed file as prior SQLite evidence.
        ['', '-wal', '-shm'].forEach(suffix => { try { fs.rmSync(`${databaseFile}${suffix}`, { force: true }); } catch (_) {} });
        try { atomicWrite(migrationErrorFile, JSON.stringify({ at: new Date().toISOString(), message: storageError }, null, 2)); } catch (_) {}
      }
    }
    storageMode = 'error';
  }
}

// A database from before customers had ids (customer-ids.js) gets them once: a full backup first, then every
// profile and order in one transaction, which either completes or leaves the data as it was. If the backup
// cannot be made nothing is changed and the next start tries again; until then the app works as before and
// renames are read the old way. `backup:false` is for a restore, which has just made its own.
function giveCustomersIds({ backup = true } = {}) {
  if (storageMode !== 'sqlite' || !database) return;
  try {
    let revision = storageRevision;
    const result = addCustomerIdsOnce(database, {
      backup: backup ? () => createBackup(true, { reason:'migrate', rotate:false }) : null,
      insideTransaction: () => {
        revision = Number(metadataValue('revision', '0')) + 1;
        setMetadata('revision', String(revision));
      }
    });
    if (!result.ok) throw new Error(result.message);
    if (result.profiles || result.orders) storageRevision = revision;
  } catch (error) {
    console.error(`Customer ids were not added, the data is unchanged: ${error.message || error}`);
  }
}

function readCurrentPayload() {
  if (storageMode === 'sqlite') return readStateFromDatabase();
  throw new Error(storageError || 'storage unavailable');
}

// 版本号以数据库里的为准：同一个数据目录被第二个服务进程写过时，本进程内存里的数字是旧的，
// 页面拿着旧版本号保存会一直 409，重新加载也出不来。
function currentStorageRevision() {
  if (storageMode !== 'sqlite' || !database) return storageRevision;
  try {
    const revision = Number(metadataValue('revision', String(storageRevision)));
    if (Number.isSafeInteger(revision)) storageRevision = revision;
  } catch (_) {}
  return storageRevision;
}

// 数据和版本号在同一个读事务里取：两者对得上。
function readCurrentPayloadWithRevision() {
  if (storageMode !== 'sqlite' || !database) return { ...readCurrentPayload(), revision: storageRevision };
  database.exec('BEGIN');
  try {
    const payload = readCurrentPayload();
    const revision = currentStorageRevision();
    database.exec('COMMIT');
    return { ...payload, revision };
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch (_) {}
    throw error;
  }
}

// 常见的存储错误说成人话（以前直接回英文原文「database or disk is full」）。code 给页面区分原因。
function friendlySaveError(error) {
  const text = `${error?.code || ''} ${error?.message || ''}`;
  if (/SQLITE_FULL|disk is full|ENOSPC/i.test(text)) return { code: 'disk-full', message: 'Mac 磁盘空间不足，数据没有存进去。清理出空间后会自动继续保存。' };
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(text)) return { code: 'db-busy', message: '数据库正被其他程序占用，稍后会自动重试。' };
  if (/EACCES|EPERM|SQLITE_READONLY|readonly database/i.test(text)) return { code: 'no-permission', message: '没有权限写入数据目录，请检查文件夹权限。' };
  return null;
}

function saveCurrentPayload(payload, options = {}) {
  if (storageMode === 'sqlite') return writeStateToDatabase(payload, options);
  throw new Error(storageError || 'storage unavailable');
}

function safeFilePart(value = '') {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^\.+$/, '')
    .slice(0, 80) || 'file';
}

function extensionForMime(mime = '') {
  if (/avif/i.test(mime)) return 'avif';
  if (/webp/i.test(mime)) return 'webp';
  if (/png/i.test(mime)) return 'png';
  if (/jpe?g/i.test(mime)) return 'jpg';
  return 'bin';
}

function availableFileName(dir, base, ext) {
  let index = 1;
  let name = `${base}.${ext}`;
  while (fs.existsSync(path.join(dir, name))) {
    index += 1;
    name = `${base}-${index}.${ext}`;
  }
  return name;
}

function parseImageDataUrl(value = '') {
  const match = String(value || '').match(/^data:(image\/(?:avif|png|jpe?g|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) throw httpError(415, '图片格式不支持：只接受 PNG、JPEG、WebP、AVIF 的 data URL');
  return { mime: match[1].toLowerCase(), buffer: Buffer.from(match[2].replace(/\s+/g, ''), 'base64') };
}

function attachmentPublicUrl(relativePath = '') {
  return `/attachments/${String(relativePath).split('/').map(encodeURIComponent).join('/')}`;
}

function attachmentTargetFromUrl(fileUrl = '') {
  const parsed = new URL(String(fileUrl || ''), `http://127.0.0.1:${port}`);
  if (!parsed.pathname.startsWith('/attachments/')) throw httpError(400, 'unsupported attachment url');
  let relative;
  try { relative = decodeURIComponent(parsed.pathname.replace(/^\/attachments\//, '')); } catch (_) { throw httpError(400, 'unsupported attachment url'); }
  const target = path.resolve(attachmentsDir, relative);
  const root = path.resolve(attachmentsDir);
  if (!target.startsWith(root + path.sep)) throw httpError(400, 'unsupported attachment path');
  return target;
}

async function saveAttachmentImage(body = {}) {
  ensureStorage();
  const orderId = safeFilePart(body.orderId || 'draft');
  const dir = path.join(attachmentsDir, orderId);
  fs.mkdirSync(dir, { recursive: true });
  const sourceImage = parseImageDataUrl(body.data);
  // 页面只送来本机压缩过的图（原图不落盘）；配了 TinyPNG 再压一遍，结果更大就留本机压缩版。
  const tinified = await optimizeAttachmentWithTinify(sourceImage);
  const image = tinified.optimized && tinified.buffer.length >= sourceImage.buffer.length
    ? { ...sourceImage, optimized: false, fallback: false, compressionCount: tinified.compressionCount }
    : tinified;
  const locallyCompressed = body.compressed === true;
  if (image.buffer.length > 64 * 1024 * 1024) throw new Error('image too large');
  const base = safeFilePart(path.parse(body.fileName || 'clipboard').name);
  const ext = extensionForMime(image.mime);
  const fileName = availableFileName(dir, base, ext);
  fs.writeFileSync(path.join(dir, fileName), image.buffer);

  let thumbName = '';
  let thumbSize = 0;
  if (body.thumbData) {
    const thumb = parseImageDataUrl(body.thumbData);
    if (thumb.buffer.length <= 512 * 1024) {
      const thumbExt = extensionForMime(body.thumbMimeType || thumb.mime);
      thumbName = availableFileName(dir, `${path.parse(fileName).name}-thumb`, thumbExt);
      thumbSize = thumb.buffer.length;
      fs.writeFileSync(path.join(dir, thumbName), thumb.buffer);
    }
  }

  const relative = `${orderId}/${fileName}`;
  const thumbRelative = thumbName ? `${orderId}/${thumbName}` : relative;
  return {
    ok: true,
    name: path.parse(fileName).name,
    fileUrl: attachmentPublicUrl(relative),
    thumbUrl: attachmentPublicUrl(thumbRelative),
    size: image.buffer.length,
    thumbSize,
    optimized: image.optimized,
    optimizer: image.optimized ? 'TinyPNG' : locallyCompressed ? '本机压缩' : '本地原图',
    compressed: locallyCompressed || image.optimized,
    fallback: image.fallback,
    compressionCount: image.compressionCount
  };
}

function collectAttachmentRefs(value, refs = new Set()) {
  if (!value || typeof value !== 'object') return refs;
  if (Array.isArray(value)) {
    value.forEach(item => collectAttachmentRefs(item, refs));
    return refs;
  }
  ['fileUrl', 'thumbUrl'].forEach(key => {
    const url = value[key];
    if (!url) return;
    try {
      refs.add(attachmentTargetFromUrl(url));
    } catch (_) {}
  });
  Object.values(value).forEach(item => collectAttachmentRefs(item, refs));
  return refs;
}

function cleanupOrphanAttachments({ minAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  ensureStorage();
  if (!fs.existsSync(attachmentsDir)) return { deleted: 0 };
  let data;
  try { data = readCurrentPayload(); } catch (_) { return { deleted: 0 }; }
  let refs;
  try { refs = retainedAttachmentRefs(data); }
  catch (_) { return { deleted: 0, skipped:true, reason:'backup references unavailable' }; }
  // 已经被压缩版换掉的旧原图：附件文件夹和每份备份的附件文件夹里一起删（用户 2026-11-18），不等备份轮换。
  let replaced = 0;
  try { replaced = removeReplacedOriginals(data); } catch (error) { console.error(`Replaced originals kept: ${error.message}`); }
  const now = Date.now();
  let deleted = 0;
  const walk = dir => {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(entry => {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(target);
        return;
      }
      try {
        const stat = fs.statSync(target);
        if (!refs.has(target) && now - stat.mtimeMs >= minAgeMs) {
          fs.unlinkSync(target);
          deleted += 1;
        }
      } catch (_) {}
    });
  };
  walk(attachmentsDir);
  removeEmptyDirsUnder(attachmentsDir);
  return { deleted, replaced };
}

function backupOrders(file) {
  if (file.endsWith('.json')) {
    const payload = readJson(file);
    return ordersOf(payload?.data || payload);
  }
  const backup = new DatabaseSync(file, { readOnly:true });
  try {
    const hasOrders = backup.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orders'").get();
    return hasOrders ? backup.prepare('SELECT data_json FROM orders').all().map(row => JSON.parse(row.data_json)) : [];
  } finally { backup.close(); }
}
// 旧原图（补压时换成了压缩版、只剩备份还用着的那份）从附件文件夹和所有备份的附件文件夹里删掉，返回删了几个文件。
// 哪些算「换掉的」见 attachment-cleanup.js：用户删掉的附件、彻底删除的订单上的图不算，备份里照旧留着。
// 一份备份读不出来就整轮不删：不知道它里面的图是不是被换掉的。
function removeReplacedOriginals(data) {
  const currentOrders = ordersOf(data?.data || data);
  const successors = compressedSuccessors(currentOrders);
  if (!successors.size || !fs.existsSync(backupDir)) return 0;
  const backups = fs.readdirSync(backupDir).filter(name => isOtsBackupFile(name));
  const urls = new Set();
  for (const name of backups) {
    for (const url of replacedOriginalUrls(currentOrders, backupOrders(path.join(backupDir, name)), successors)) urls.add(url);
  }
  const inUse = collectAttachmentRefs(data);
  const root = path.resolve(attachmentsDir);
  const folders = [attachmentsDir, ...backups.map(name => path.join(backupDir, name) + '.attachments').filter(dir => fs.existsSync(dir))];
  let removed = 0;
  urls.forEach(url => {
    let target;
    try { target = attachmentTargetFromUrl(url); } catch (_) { return; }
    if (inUse.has(target)) return;
    const relative = path.relative(root, target);
    folders.forEach(folder => {
      try {
        fs.unlinkSync(path.join(folder, relative));
        removed += 1;
      } catch (_) {}
    });
  });
  folders.slice(1).forEach(removeEmptyDirsUnder);
  return removed;
}
function removeEmptyDirsUnder(dir) {
  if (!fs.existsSync(dir)) return;
  fs.readdirSync(dir, { withFileTypes:true }).forEach(entry => {
    if (!entry.isDirectory()) return;
    const sub = path.join(dir, entry.name);
    removeEmptyDirsUnder(sub);
    try { if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub); } catch (_) {}
  });
}

// 保存之后清一轮已被压缩版换掉的旧原图（removeReplacedOriginals），不用等下次打开 App（用户 2026-11-18）。
// 别的没人用的图（放了一天以上、数据库和备份都没用到）仍只在启动时清（cleanupOrphanAttachments）：App 开着的时候，
// 订单弹窗或抽屉里粘贴了还没保存的图也是「没人用」，弹窗开过一天再有别的保存，就会把它删掉。
// 读备份要一点时间，放在回复之后：一次保存后过几秒做（连着保存只做一次），两轮之间至少隔几分钟。
// 两个环境变量只给测试用（TRADE_ATTACHMENT_CLEANUP_DELAY_MS / _GAP_MS）。
const orphanCleanupDelayMs = Math.max(0, Number(process.env.TRADE_ATTACHMENT_CLEANUP_DELAY_MS ?? 10 * 1000) || 0);
const orphanCleanupGapMs = Math.max(0, Number(process.env.TRADE_ATTACHMENT_CLEANUP_GAP_MS ?? 5 * 60 * 1000) || 0);
let orphanCleanupLastAt = 0;
let orphanCleanupTimer = null;
function cleanupReplacedOriginals() {
  ensureStorage();
  if (!fs.existsSync(attachmentsDir)) return { replaced: 0 };
  let data;
  try { data = readCurrentPayload(); } catch (_) { return { replaced: 0 }; }
  return { replaced: removeReplacedOriginals(data) };
}
function scheduleOrphanAttachmentCleanup() {
  if (orphanCleanupTimer) return;
  const wait = Math.max(orphanCleanupDelayMs, orphanCleanupLastAt ? orphanCleanupLastAt + orphanCleanupGapMs - Date.now() : 0);
  orphanCleanupTimer = setTimeout(() => {
    orphanCleanupTimer = null;
    orphanCleanupLastAt = Date.now();
    try { cleanupReplacedOriginals(); } catch (error) { console.error(`Attachment cleanup skipped: ${error.message}`); }
  }, wait);
  orphanCleanupTimer.unref?.();
}

function backupAttachmentRefs(file) {
  if (file.endsWith('.json')) return collectAttachmentRefs(readJson(file));
  const backup = new DatabaseSync(file, { readOnly:true });
  try {
    const refs = new Set();
    const tables = new Set(backup.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    for (const table of ['orders', 'customers', 'tracking_lookups', 'app_state']) {
      if (!tables.has(table)) continue;
      for (const row of backup.prepare(`SELECT data_json FROM ${table}`).all()) {
        collectAttachmentRefs(JSON.parse(row.data_json), refs);
      }
    }
    return refs;
  } finally { backup.close(); }
}
function retainedAttachmentRefs(payload = readCurrentPayload()) {
  const refs = collectAttachmentRefs(payload);
  for (const name of fs.readdirSync(backupDir).filter(name => isOtsBackupFile(name))) {
    for (const file of backupAttachmentRefs(path.join(backupDir, name))) refs.add(file);
  }
  return refs;
}
// The newest earlier backup of this database that has an attachments folder: what the next backup can share files with.
function previousBackupAttachmentsDir(tag = '') {
  const own = fs.readdirSync(backupDir).map(parseBackupName)
    .filter(item => item && item.name.endsWith('.sqlite') && (!item.tag || !tag || item.tag === tag))
    .sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1));
  for (const item of own) {
    const dir = path.join(backupDir, item.name) + '.attachments';
    if (fs.existsSync(dir)) return dir;
  }
  return '';
}
// A backup interrupted halfway (the app was force-quit, the disk went away) leaves its staging files behind; nothing reads them.
function removeStaleBackupStaging(now = Date.now()) {
  for (const name of fs.readdirSync(backupDir)) {
    const base = name.replace(/\.partial(\.attachments)?$/, '');
    if (base === name || !isOtsBackupFile(base)) continue;
    const file = path.join(backupDir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > 60 * 60 * 1000) fs.rmSync(file, { recursive:true, force:true });
    } catch (_) {}
  }
}
// Each backup has its own complete attachments folder; a file the previous backup already holds is shared with it, not written again (see backup-attachments.js).
function copyBackupAttachments(backupFile, previousDir = '') {
  const dir = backupFile + '.attachments';
  fs.mkdirSync(dir, { recursive:true, mode:0o700 });
  const copier = createAttachmentCopier({ previous: relative => previousDir ? path.join(previousDir, relative) : '' });
  for (const source of backupAttachmentRefs(backupFile)) {
    const relative = path.relative(attachmentsDir, source);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid backup attachment path');
    // 本机没有的附件（换电脑后导入的数据文件、被清理过的旧图）记在 missing 清单里，不拖垮整份备份。
    if (!fs.existsSync(source)) continue;
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive:true, mode:0o700 });
    copier.place(source, target, relative);
  }
  return copier.counts;
}
function missingAttachmentReport() {
  // 数据库照常备份；缺的图片按订单列出来，写进备份旁边的 .missing.json，并告诉页面。
  const orders = new Map();
  let count = 0;
  for (const row of database.prepare('SELECT num, data_json FROM orders').all()) {
    const missing = [...collectAttachmentRefs(JSON.parse(row.data_json))].filter(file => !fs.existsSync(file));
    if (!missing.length) continue;
    count += missing.length;
    const label = String(row.num || '').trim() || '未编号订单';
    orders.set(label, (orders.get(label) || 0) + missing.length);
  }
  return { count, orders:[...orders].map(([orderNum, files]) => ({ orderNum, files })) };
}
function missingAttachmentMessage(missing) {
  if (!missing?.count) return '';
  const names = missing.orders.slice(0, 10).map(item => item.orderNum).join('、');
  const more = missing.orders.length > 10 ? ` 等 ${missing.orders.length} 个订单` : '';
  return `已备份，但 ${missing.count} 个附件文件在本机找不到（订单 ${names}${more}），这些图片没有进备份。`;
}
// 备份 / 导出写盘失败的常见原因翻成中文（以前只显示「备份失败」或英文 ENOSPC 原文）。
function friendlyStorageError(error, where = '备份目录') {
  const text = `${error?.code || ''} ${error?.message || ''}`;
  if (/ENOSPC|SQLITE_FULL|disk is full|no space/i.test(text)) return httpError(507, `${where}所在的磁盘空间不足，请清理磁盘或换一个目录`, { code:'disk_full' });
  if (/EACCES|EPERM|EROFS|read-only file system|readonly/i.test(text)) return httpError(500, `${where}没有写入权限，请换一个目录`, { code:'no_permission' });
  if (/ENOENT|ENOTDIR|EIO|ETIMEDOUT/i.test(text)) return httpError(503, `${where}暂时不可用（网盘或外置盘没有连上？）`, { code:'unavailable' });
  return error;
}
function databaseTag(db = database) {
  try {
    const row = db.prepare("SELECT value FROM metadata WHERE key = 'database_id'").get();
    return String(row?.value || '').toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 6);
  } catch (_) { return ''; }
}
function removeBackupFiles(name) {
  const file = path.join(backupDir, name);
  fs.rmSync(file, { force:true });
  fs.rmSync(file + '.attachments', { recursive:true, force:true });
  fs.rmSync(file + '.missing.json', { force:true });
}
function createBackup(force = false, { beforeChange = false, reason = '', rotate = true } = {}) {
  ensureStorage();
  if (storageMode !== 'sqlite' || !database) return { ok: false, message: storageError || 'SQLite unavailable' };
  const label = backupReasons.includes(reason) ? reason : beforeChange ? 'change' : '';
  let meta = {};
  if (fs.existsSync(backupMetaFile)) {
    try { meta = readJson(backupMetaFile); } catch (_) {}
  }
  const now = Date.now();
  if (!force && meta.lastBackupAt && now - meta.lastBackupAt < 60 * 60 * 1000) {
    return { ok: true, skipped: true };
  }
  const extension = 'sqlite';
  const tag = databaseTag();
  const backupName = availableFileName(backupDir, `trade-order-data-${timestamp()}${tag ? `-${tag}` : ''}${label ? `-before-${label}` : ''}`, extension);
  const backupFile = path.join(backupDir, backupName);
  const stagingFile = backupFile + '.partial';
  const missing = missingAttachmentReport();
  try { removeStaleBackupStaging(now); } catch (_) {}
  database.exec('PRAGMA wal_checkpoint(FULL)');
  const quoted = stagingFile.replaceAll("'", "''");
  let attachmentCopies;
  try {
    const previousDir = previousBackupAttachmentsDir(tag);
    database.exec(`VACUUM INTO '${quoted}'`);
    fs.chmodSync(stagingFile, 0o600);
    attachmentCopies = copyBackupAttachments(stagingFile, previousDir);
    if (missing.count) atomicWrite(backupFile + '.missing.json', JSON.stringify({ missingAttachments:missing.orders, count:missing.count }, null, 2));
    fs.renameSync(stagingFile + '.attachments', backupFile + '.attachments');
    fs.renameSync(stagingFile, backupFile);
  } catch (error) {
    fs.rmSync(stagingFile, { force:true });
    fs.rmSync(stagingFile + '.attachments', { recursive:true, force:true });
    fs.rmSync(backupFile + '.attachments', { recursive:true, force:true });
    fs.rmSync(backupFile + '.missing.json', { force:true });
    throw friendlyStorageError(error);
  }
  let rotated = 0;
  try {
    if (rotate) backupsToRotate(fs.readdirSync(backupDir).filter(name => isOtsBackupFile(name, extension)), { now, tag }).forEach(name => {
      if (name === backupName) return;
      removeBackupFiles(name);
      rotated += 1;
    });
  } catch (_) {}
  atomicWrite(backupMetaFile, JSON.stringify({ lastBackupAt: now, lastBackupFile: backupFile }, null, 2));
  const summary = backupSummary();
  return {
    ok:true, file:backupFile, name:backupName, attachmentsDir:backupFile + '.attachments',
    attachmentCount:attachmentCopies.cloned + attachmentCopies.linked + attachmentCopies.copied, attachmentCopies, rotated,
    sqliteCount:summary.sqliteCount, oldestBackupAt:summary.oldestBackupAt,
    ...(missing.count ? { missingAttachments:missing.orders, warning:missingAttachmentMessage(missing) } : {})
  };
}

// Created once per open database: creating it runs the table setup and the legacy-type migration.
let subscriptionStoreCache = null;
function subscriptionStore() {
  if (!database || storageMode !== 'sqlite') throw httpError(503, '续费数据库暂不可用');
  if (subscriptionStoreCache?.db !== database) subscriptionStoreCache = { db:database, store:createSubscriptionStore(database) };
  return subscriptionStoreCache.store;
}
let costStoreCache = null;
function costStore() {
  if (!database || storageMode !== 'sqlite') throw httpError(503, '费用数据库暂不可用');
  if (costStoreCache?.db !== database) costStoreCache = { db:database, store:createCostStore(database) };
  return costStoreCache.store;
}
let myTaskStoreCache = null;
function myTaskStore() {
  if (!database || storageMode !== 'sqlite') throw httpError(503, '任务数据库暂不可用');
  if (myTaskStoreCache?.db !== database) myTaskStoreCache = { db:database, store:createMyTaskStore(database) };
  return myTaskStoreCache.store;
}
// 平台费用和公司成本的笔数 + 记了数的月份格子：恢复备份前比数量用。还没搬过的旧库（第一版的阿里费用表）也算上。
function costCount(db) {
  return ['cost_items', 'cost_months', 'alibaba_costs', 'alibaba_ad_months'].reduce((sum, table) => sum + tableCount(db, table), 0);
}

function automaticBackup() {
  try { return createBackup(false); } catch (error) {
    return { ok: false, message: error.message || 'automatic backup failed' };
  }
}

function backupSummary() {
  ensureStorage();
  const backups = fs.readdirSync(backupDir)
    .filter(name => isOtsBackupFile(name))
    .sort()
    .reverse();
  let meta = {};
  if (fs.existsSync(backupMetaFile)) {
    try { meta = readJson(backupMetaFile); } catch (_) {}
  }
  return {
    ok: true,
    count: backups.length,
    sqliteCount: backups.filter(name => name.endsWith('.sqlite')).length,
    jsonCount: backups.filter(name => name.endsWith('.json')).length,
    latest: backups[0] || null,
    dir: backupDir,
    defaultDir: defaultBackupDir,
    isDefault: backupDir === defaultBackupDir,
    dirError: backupDirError,
    lastBackupAt: Number(meta.lastBackupAt) || 0,
    lastBackupFile: meta.lastBackupFile || '',
    // 设置里显示「最早可以回到」：按文件名里的时间，不按修改时间（拷来拷去会变）。
    oldestBackupAt: (() => { const times = backups.map(parseBackupName).filter(item => item && item.name.endsWith('.sqlite')).map(item => item.at); return times.length ? Math.min(...times) : 0; })()
  };
}

// 设置 → 数据管理 →「占用空间」：图片按订单汇总（订单号 + 它引用的附件，含垃圾箱和已删除订单），缩略图单独认。
// 软件本身只有从 .app 里跑起来时才有（开发、测试时 resourcesDir 不在 .app 里）。
const bundleId = 'com.local.tradeordersystem';
function storageUsage() {
  ensureStorage();
  let payload = {};
  try { payload = readCurrentPayload().data || {}; } catch (_) {}
  const owners = [];
  const thumbs = new Set();
  const noteThumbs = value => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(noteThumbs); return; }
    if (value.thumbUrl && value.thumbUrl !== value.fileUrl) {
      try { thumbs.add(attachmentTargetFromUrl(value.thumbUrl)); } catch (_) {}
    }
    Object.values(value).forEach(noteThumbs);
  };
  for (const key of orderBuckets) {
    for (const order of Array.isArray(payload[key]) ? payload[key] : []) {
      owners.push({ label: String(order?.num || '').trim() || '未编号订单', files: collectAttachmentRefs(order) });
      noteThumbs(order);
    }
  }
  // 客户档案、物流查询记录里引用的附件：不按订单列，但算「在用」。
  const rest = { ...payload };
  orderBuckets.forEach(key => { delete rest[key]; });
  owners.push({ label: '', files: collectAttachmentRefs(rest) });
  noteThumbs(rest);
  // 只认正在跑的这个软件：运行环境（node-runtime）就在这个 .app 里。开发时 mac-app/ 下另有一份本机构建，那份不算。
  const bundle = /\.app\/Contents\/Resources$/.test(resourcesDir) ? path.resolve(resourcesDir, '..', '..') : '';
  const appDir = bundle && process.execPath.startsWith(bundle + path.sep) ? bundle : '';
  const library = path.join(os.homedir(), 'Library');
  return measureStorage({
    appDir, runtimeFile: process.execPath, supportDir, attachmentsDir, databaseFile, backupDir, owners, thumbs, top: 3,
    cacheDirs: process.platform === 'darwin' ? [
      path.join(library, 'Caches', bundleId), path.join(library, 'WebKit', bundleId),
      path.join(library, 'HTTPStorages', bundleId), path.join(library, 'HTTPStorages', `${bundleId}.binarycookies`)
    ] : []
  }).then(result => ({ ...result, backups: { ...result.backups, isDefault: backupDir === defaultBackupDir } }));
}

// ---- 从备份恢复 ----
// 设置 → 数据管理 →「从备份恢复…」：列出备份目录里的每一份；选一份先看和当前数据的对比，确认后由服务端一次做完：
// 先给当前数据做一份「恢复前」快照 → 校验备份 → 关库、原子替换 → 并回附件（不覆盖已有文件）→ 身份标记换成备份的 → 版本号调大。
// 换电脑时把「备份目录」选到 iCloud 里的旧备份文件夹，就能在这里看到并恢复。
function resolveBackupFile(name) {
  const clean = String(name || '');
  if (!clean || path.basename(clean) !== clean || !isOtsBackupFile(clean, 'sqlite')) throw httpError(400, '备份文件名不对');
  const file = path.join(backupDir, clean);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw httpError(404, '找不到这份备份，可能已被轮转删除或移走');
  return file;
}
function tableCount(db, table) {
  try { return Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count); } catch (_) { return 0; }
}
function listBackups() {
  ensureStorage();
  const tag = database ? databaseTag() : '';
  const backups = fs.readdirSync(backupDir)
    .filter(name => isOtsBackupFile(name, 'sqlite'))
    .map(parseBackupName)
    .sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1))
    .map(item => {
      const file = path.join(backupDir, item.name);
      let size = 0;
      try { size = fs.statSync(file).size; } catch (_) {}
      let missingAttachments = 0;
      try { missingAttachments = Number(readJson(file + '.missing.json').count) || 0; } catch (_) {}
      return { name:item.name, at:item.at, reason:item.reason, mine:!item.tag || !tag || item.tag === tag, size, hasAttachments:fs.existsSync(file + '.attachments'), missingAttachments };
    });
  return { ok:true, dir:backupDir, isDefault:backupDir === defaultBackupDir, storageMode, storageError, backups };
}
function openBackupReadOnly(file) {
  let db;
  try { db = new DatabaseSync(file, { readOnly:true }); }
  catch (error) { throw httpError(422, `这份备份打不开：${String(error.message || error).slice(0, 120)}`); }
  try {
    const integrity = String(db.prepare('PRAGMA integrity_check').get()?.integrity_check || 'unknown');
    if (integrity !== 'ok') throw httpError(422, `这份备份已损坏：${integrity.slice(0, 120)}`);
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    if (!['metadata', 'orders', 'customers'].every(name => tables.has(name))) throw httpError(422, '这不是本系统的数据库备份');
    return db;
  } catch (error) {
    try { db.close(); } catch (_) {}
    throw error.status ? error : httpError(422, `这份备份打不开：${String(error.message || error).slice(0, 120)}`);
  }
}
function backupPreview(name) {
  ensureStorage();
  const file = resolveBackupFile(name);
  const info = parseBackupName(name);
  const db = openBackupReadOnly(file);
  try {
    const payload = readStateFromDatabase(db);
    const current = storageMode === 'sqlite' && database ? readCurrentPayload().data : null;
    let missingAttachments = 0;
    try { missingAttachments = Number(readJson(file + '.missing.json').count) || 0; } catch (_) {}
    return {
      ok:true, name, at:info.at, reason:info.reason,
      counts:{ ...payloadCounts(payload.data), subscriptions:tableCount(db, 'subscriptions'), costs:costCount(db), myTasks:tableCount(db, 'my_tasks'), whatsappMessages:tableCount(db, 'whatsapp_messages') },
      current:current ? { ...payloadCounts(current), subscriptions:tableCount(database, 'subscriptions'), costs:costCount(database), myTasks:tableCount(database, 'my_tasks'), whatsappMessages:tableCount(database, 'whatsapp_messages') } : null,
      diff:current ? diffStateData(current, payload.data) : null,
      hasAttachments:fs.existsSync(file + '.attachments'),
      missingAttachments,
      storageMode, storageError
    };
  } finally { db.close(); }
}
// Check every component before reading, copying or accepting an existing file as restored.
function restoreAttachmentStat(root, relative) {
  let file = root;
  const parts = relative.split(path.sep);
  for (let i = 0; i <= parts.length; i++) {
    const stat = fs.lstatSync(file, { throwIfNoEntry:false });
    if (!stat) return null;
    if (i === parts.length && stat.isFile()) return stat;
    if (i === parts.length || !stat.isDirectory()) throw new Error('路径含有链接或文件类型不符');
    file = path.join(file, parts[i]);
  }
}
function attachmentDigest(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(65536);
    let length;
    while ((length = fs.readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, length));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}
function mergeBackupAttachments(sourceDir, refs) {
  let copied = 0;
  const failures = [];
  for (const target of refs) {
    const relative = path.relative(attachmentsDir, target);
    try {
      const existing = restoreAttachmentStat(attachmentsDir, relative);
      const sourceStat = restoreAttachmentStat(sourceDir, relative);
      const source = path.join(sourceDir, relative);
      if (existing) {
        if (sourceStat && (existing.size !== sourceStat.size || attachmentDigest(target) !== attachmentDigest(source))) {
          throw new Error('本机同名附件内容不同，已保留原文件');
        }
        continue;
      }
      if (!sourceStat) throw new Error('备份和本机均缺少此附件');
      fs.mkdirSync(path.dirname(target), { recursive:true, mode:0o700 });
      // Publish only a complete copy, so a crash cannot leave a partial file under the attachment's name.
      const temp = path.join(path.dirname(target), `.restore-${crypto.randomUUID()}.tmp`);
      try {
        fs.copyFileSync(source, temp, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(temp, 0o600);
        fs.renameSync(temp, target);
      } finally { fs.rmSync(temp, { force:true }); }
      copied += 1;
    } catch (error) {
      failures.push({ file:relative, reason:error.code || error.message });
    }
  }
  return { restoredAttachments:copied, attachmentFailures:failures };
}
const restoreFiles = [databaseFile, databaseFile + '-wal', databaseFile + '-shm', storageMarkerFile];
const pendingRestoreFile = path.join(supportDir, 'restore-pending.json');
const committedRestoreFile = path.join(supportDir, 'restore-committed.json');

// Before commit, restore every original. After commit, only discard the parked originals.
// Running this a second time is safe even if the first recovery stopped between file operations.
function finishRestoreJournal(file, committed) {
  if (!fs.existsSync(file)) return;
  const { id, originals, phase } = readJson(file);
  const draining = !committed && phase === 'draining';
  const validOriginals = Array.isArray(originals) && originals.length === restoreFiles.length
    && originals.every(value => typeof value === 'boolean');
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || (!draining && !validOriginals)) {
    throw new Error('备份恢复记录损坏');
  }
  if (!draining) {
    // Cut off while the backup was being opened, SQLite may have left a rollback journal of it. Beside the original it
    // would be played back into that one, so it goes before the original comes back.
    if (!committed && (!originals[0] || fs.existsSync(databaseFile + '.replaced-' + id))) fs.rmSync(databaseFile + '-journal', { force:true });
    for (const [index, live] of restoreFiles.entries()) {
      const parked = live + '.replaced-' + id;
      if (committed) fs.rmSync(parked, { force:true });
      else if (originals[index]) {
        if (fs.existsSync(parked)) fs.renameSync(parked, live);
        else if (!fs.existsSync(live)) throw new Error(`恢复时找不到原文件 ${path.basename(live)}`);
      } else fs.rmSync(live, { force:true });
    }
  }
  fs.rmSync(path.join(supportDir, `.restore-${id}.sqlite`), { force:true });
  fs.unlinkSync(file);
}
function restoreFromBackup(name) {
  ensureStorage();
  const source = resolveBackupFile(name);
  if (fs.existsSync(pendingRestoreFile)) throw httpError(503, '上次恢复尚未结束，请重新启动服务以接回原库');
  finishRestoreJournal(committedRestoreFile, true);
  const id = crypto.randomUUID();
  const staging = path.join(supportDir, `.restore-${id}.sqlite`);
  let draining = false;
  try {
    if (fs.existsSync(source + '-wal')) {
      // 只读保护下留的原始快照分成主文件和 WAL。让 SQLite 把已提交的两部分一起写进待恢复文件。
      const backup = openBackupReadOnly(source);
      try { backup.prepare('VACUUM INTO ?').run(staging); } finally { backup.close(); }
    } else {
      fs.copyFileSync(source, staging);
    }
    openBackupReadOnly(staging).close();
    const attachmentRefs = backupAttachmentRefs(staging);
    // Stop new native-host writes before waiting for existing ones and taking the safety snapshot.
    draining = true;
    atomicWrite(pendingRestoreFile, JSON.stringify({ id, phase:'draining' }));
    if (database && database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) {
      throw httpError(409, '数据库正被其他操作使用，请稍后再恢复');
    }
    // 1. 当前数据先备份一份「恢复前」快照；生成不了就不恢复。
    let safety = null;
    if (storageMode === 'sqlite' && database) {
      // 这次不轮转：要恢复的那份可能正是按规则该删的旧备份（例如从 iCloud 选回来的），它和它的附件这时还要用。
      safety = createBackup(true, { reason:'restore', rotate:false });
      if (!safety.ok) throw httpError(503, `恢复前的备份没有生成，没有恢复：${safety.message || ''}`);
    } else if (fs.existsSync(databaseFile)) {
      // 读库失败（身份标记不符等）时库没打开：把现在的文件原样拷一份（连同 -wal）。
      const rawName = availableFileName(backupDir, `trade-order-data-${timestamp()}-before-restore`, 'sqlite');
      try {
        fs.copyFileSync(databaseFile, path.join(backupDir, rawName));
        if (fs.existsSync(`${databaseFile}-wal`)) fs.copyFileSync(`${databaseFile}-wal`, path.join(backupDir, `${rawName}-wal`));
      } catch (error) {
        fs.rmSync(path.join(backupDir, rawName), { force:true });
        throw friendlyStorageError(error);
      }
      safety = { ok:true, name:rawName, file:path.join(backupDir, rawName) };
    }
    // 2. 关库、原子替换。原来的文件先挪开，新库打不开就放回去。
    const syncBefore = laicaiSync.beforeRestore();
    const previousRevision = database ? Math.max(storageRevision, Number(metadataValue('revision', '0'))) : storageRevision;
    if (database) {
      database.close();
      database = null;
    }
    subscriptionStoreCache = null;
    costStoreCache = null;
    myTaskStoreCache = null;
    integrityCache = null;
    storageMode = 'restoring';
    let revision = 0;
    let attachments;
    try {
      const originals = restoreFiles.map(file => fs.existsSync(file));
      atomicWrite(pendingRestoreFile, JSON.stringify({ id, originals }));
      draining = false;
      for (const [index, file] of restoreFiles.entries()) {
        if (originals[index]) fs.renameSync(file, file + '.replaced-' + id);
      }
      fs.renameSync(staging, databaseFile);
      database = new DatabaseSync(databaseFile);
      createDatabaseSchema();
      const integrity = databaseIntegrity();
      if (!integrity.ok) throw new Error(`SQLite integrity check failed: ${integrity.message}`);
      // 3. 版本号比当前和备份里的都大：别的窗口再保存会得到 409，切成只读，不会把旧数据写回来。
      revision = Math.max(previousRevision, Number(metadataValue('revision', '0'))) + 1;
      setMetadata('revision', String(revision));
      if (!metadataValue('initialized', '')) setMetadata('initialized', '1');
      setMetadata('restored_from', name);
      setMetadata('restored_at', new Date().toISOString());
      // 4. 用户明确选了这份备份：身份标记换成它的数据库 id，不再被「identity does not match」拦下。
      writeStorageMarker();
      storageRevision = revision;
      storageMode = 'sqlite';
      storageError = '';
      fs.rmSync(migrationErrorFile, { force:true });
      try { fs.chmodSync(databaseFile, 0o600); } catch (_) {}
      // A backup from before customers had ids: the restored data gets them now.
      giveCustomersIds({ backup:false });
      revision = storageRevision;
      attachments = mergeBackupAttachments(source + '.attachments', attachmentRefs);
      fs.renameSync(pendingRestoreFile, committedRestoreFile);
    } catch (error) {
      try { database?.close(); } catch (_) {}
      database = null;
      storageMode = 'error';
      try {
        finishRestoreJournal(pendingRestoreFile, false);
        initializeStorage();
      } catch (rollbackError) {
        storageError = `恢复失败，原数据库回滚未完成：${rollbackError.message || rollbackError}`;
        throw httpError(500, storageError);
      }
      throw httpError(500, `恢复没有完成，数据保持原样：${error.message || error}`);
    }
    laicaiSync.afterRestore(syncBefore);
    try { finishRestoreJournal(committedRestoreFile, true); }
    catch (error) { console.warn(`Restore cleanup will be retried: ${error.message}`); }
    return { ok:true, databaseRestored:true, restored:name, revision, safetyBackup:safety?.name || '', ...attachments, counts:databaseCounts(), backups:backupSummary() };
  } finally {
    if (draining) fs.rmSync(pendingRestoreFile, { force:true });
    fs.rmSync(staging, { force:true });
  }
}
// 导入预览用：文件里引用的附件本机有没有（换电脑后导入的数据文件常常没有）。
function checkAttachmentUrls(urls) {
  if (!Array.isArray(urls)) throw httpError(400, 'urls 必须是数组');
  const missing = [];
  urls.slice(0, 20000).forEach(url => {
    if (typeof url !== 'string' || !url) return;
    let target;
    try { target = attachmentTargetFromUrl(url); } catch (_) { return; }
    if (!fs.existsSync(target)) missing.push(url);
  });
  return { ok:true, missing };
}

function isAllowedTrackingHost(hostname = '') {
  const host = String(hostname).toLowerCase();
  // 和前端 carrierDefs 的官网一一对应：UPS 单号查不了 API，只能打开官网，以前漏了 ups.com，Mac App 里点「官网查询」没反应。
  return ['dhl.com', 'fedex.com', 'ups.com'].some(domain => host === domain || host.endsWith(`.${domain}`));
}

// TRADE_RATES_OFFLINE=1 (set by scripts/run-tests.js): no exchange-rate requests to the outside, so a test's
// page never gets a real rate and saves it into the test data in the middle of the test.
const rateRequestText = process.env.TRADE_RATES_OFFLINE === '1'
  ? async () => { throw new Error('exchange-rate requests are off (TRADE_RATES_OFFLINE)'); }
  : undefined;
const { queryEcbHistoricalRates } = createEcbRates({ cacheFile:path.join(supportDir, 'exchange-rates-cache.json'), requestText:rateRequestText });
const { queryUsdCnyRate } = createUsdCnyRate({ cacheFile:path.join(supportDir, 'usd-cny-rate-cache.json'), requestText:rateRequestText });
const { queryTryCnyRate } = createTryCnyRate({ cacheFile:path.join(supportDir, 'try-cny-rate-cache.json'), requestText:rateRequestText });

async function checkApiStatus(kind) {
  if (kind === 'dhl') return checkDhlApiStatus();
  if (kind === 'fedex') return checkFedExApiStatus();
  if (kind === 'ai') return checkAiApiStatus();
  const results = await Promise.all([checkDhlApiStatus(), checkFedExApiStatus(), checkAiApiStatus()]);
  return { ok: results.every(item => item.ok), results };
}

// TRADE_ALLOW_SHARED_DATA_DIR=1：只给回归测试用，验证锁被绕过时（例如旧版本还在跑）第二个进程也报数据库里的真实版本号。
if (process.env.TRADE_ALLOW_SHARED_DATA_DIR !== '1') {
  const { acquireInstanceLock, releaseInstanceLock } = createInstanceLock({ supportDir, port });
  acquireInstanceLock();
  process.on('exit', releaseInstanceLock);
}

// `server.js backup-before-rust`: the Mac app runs this once, before the Rust backend opens the data for the first
// time. This server, whose files that backend is to read, makes a full backup, prints its name and ends.
if (process.argv[2] === 'backup-before-rust') {
  initializeStorage();
  const made = createBackup(true, { reason:'rust', rotate:false });
  database?.close();
  if (made.ok) console.log(made.name);
  else console.error(made.message);
  process.exit(made.ok ? 0 : 1);
}

ensureStorage();
migrateLegacyAiApiKey();
try { migrateLegacyTrackingSecrets(); } catch (error) {
  console.error(`Tracking credential migration skipped: ${error.message}`);
}
initializeStorage();
cleanupOrphanAttachments();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    validateHost(req);
    validateOrigin(req);
    validateFetchSite(req);
    const isAppDocument = req.method === 'GET' && (url.pathname === '/' || url.pathname === '/trade-order-system.html');
    if (isAppDocument && url.searchParams.has('token')) {
      if (!tokenMatches(url.searchParams.get('token'))) throw httpError(401, 'invalid API session token');
      const redirectTarget = new URL('/trade-order-system.html', `http://127.0.0.1:${port}`);
      for (const [key, value] of url.searchParams) {
        if (key !== 'token') redirectTarget.searchParams.append(key, value);
      }
      // 令牌放在地址的 # 后面交给页面：# 后的内容不会发给服务器、也不进 Referer；页面读出后存进 sessionStorage，再把地址换回 #dashboard。
      return send(res, 303, '', 'text/plain; charset=utf-8', {
        Location: `${redirectTarget.pathname}${redirectTarget.search}#ots-token=${encodeURIComponent(apiToken)}`,
        'Set-Cookie': sessionCookieHeader()
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      const integrity = storageMode === 'sqlite' ? recentDatabaseIntegrity() : { ok: false, message: storageError || storageMode };
      const authorized = requestIsAuthorized(req);
      const health = {
        ok: integrity.ok,
        appUpdatedAt,
        storageMode,
        storageRevision: currentStorageRevision()
      };
      // instanceNonce 只给带令牌的请求：它是 Mac App 认「这是我启动的服务」的依据，公开了别的程序就能冒充。
      // 不带令牌的 Mac App 体检用 challenge 换 proof（见 request-guard 的 healthProof），令牌不先交出去。
      const challenge = url.searchParams.get('challenge') || '';
      if (/^[0-9a-f]{32,128}$/.test(challenge)) health.proof = healthProof(instanceNonce, challenge);
      if (authorized) {
        Object.assign(health, {
          instanceNonce,
          storageError,
          integrity,
          dataFile: storageMode === 'sqlite' ? databaseFile : dataFile,
          legacyJsonFile: fs.existsSync(dataFile) ? dataFile : '',
          backupDir,
          backups: backupSummary(),
          counts: integrity.ok ? databaseCounts() : null,
          migration: storageMode === 'sqlite' ? {
            migratedAt: metadataValue('migrated_at', ''),
            source: metadataValue('migration_source', ''),
            archive: metadataValue('migration_archive', ''),
            counts: metadataValue('migration_counts', '')
          } : null
        });
      } else {
        health.integrity = { ok: integrity.ok, message: integrity.ok ? 'ok' : 'storage unavailable' };
      }
      return send(res, integrity.ok ? 200 : 500, JSON.stringify(health));
    }
    const pageResource = req.method === 'GET' && !url.pathname.startsWith('/api/');
    if (!requestIsAuthorized(req) && !(pageResource && requestHasPageSession(req))) {
      throw httpError(401, 'API session token required');
    }
    requireJsonContentType(req, url.pathname);
    const gated = url.pathname.startsWith('/attachments/') || (url.pathname.startsWith('/api/') && !loginOpenPaths.has(url.pathname));
    if (gated && !companyLogin.isOpen()) {
      throw httpError(401, '请先登录 OTS', { publicDetails:{ code:'login_required' } });
    }
    if (req.method === 'GET' && url.pathname === '/api/login') {
      return send(res, 200, JSON.stringify({ ok:true, ...companyLogin.status({ check:url.searchParams.get('check') === '1' }) }));
    }
    if (req.method === 'POST' && url.pathname === '/api/login/code') {
      const body = await readJsonBody(req);
      return send(res, 200, JSON.stringify(await companyLogin.requestCode(body?.email)));
    }
    if (req.method === 'POST' && url.pathname === '/api/login/verify') {
      const body = await readJsonBody(req);
      const verified = await companyLogin.verify(body?.email, body?.code);
      laicaiSync.resume();
      return send(res, 200, JSON.stringify(verified));
    }
    if (req.method === 'POST' && url.pathname === '/api/login/logout') {
      return send(res, 200, JSON.stringify(await companyLogin.logout()));
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/trade-order-system.html')) {
      return send(res, 200, pageWithPrefs(fs.readFileSync(htmlFile, 'utf8'), uiPrefs.read()), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname.startsWith('/attachments/')) {
      ensureStorage();
      let relative = '';
      try { relative = decodeURIComponent(url.pathname.replace(/^\/attachments\//, '')); } catch (_) { throw httpError(400, 'invalid attachment path'); }
      const target = path.resolve(attachmentsDir, relative);
      const root = path.resolve(attachmentsDir);
      if (!target.startsWith(root + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return send(res, 404, JSON.stringify({ ok: false, message: 'attachment not found' }));
      }
      const ext = path.extname(target).toLowerCase();
      const type = ext === '.avif' ? 'image/avif' : ext === '.webp' ? 'image/webp' : ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'application/octet-stream';
      return send(res, 200, fs.readFileSync(target), type);
    }
    if (req.method === 'GET' && url.pathname === '/api/data') {
      ensureStorage();
      return send(res, 200, JSON.stringify(readCurrentPayloadWithRevision()));
    }
    // 页面每隔一会儿、窗口回到前台时看一眼版本号：别的窗口存过、自己又没有待保存的修改，就悄悄读最新数据。
    if (req.method === 'GET' && url.pathname === '/api/revision') {
      ensureStorage();
      return send(res, 200, JSON.stringify({ ok: true, revision: currentStorageRevision() }));
    }
    if (req.method === 'GET' && url.pathname === '/api/whatsapp/messages') {
      if (!database || storageMode !== 'sqlite') throw httpError(503, '聊天数据库暂不可用');
      const result = createWhatsAppStore(database).messages({
        customer:url.searchParams.get('customer'), before:url.searchParams.get('before'), limit:50
      });
      return send(res, 200, JSON.stringify(result));
    }
    if (req.method === 'POST' && url.pathname === '/api/save') {
      const requestPayload = await readJsonBody(req);
      const payload = requestPayload && requestPayload.state && typeof requestPayload.state === 'object'
        ? requestPayload.state
        : requestPayload;
      const baseRevision = requestPayload?.baseRevision ?? payload?.baseRevision;
      ensureStorage();
      const result = saveCurrentPayload(payload, { baseRevision, saveId:requestPayload?.saveId, customerMoves:requestPayload?.customerMoves, customerDeletes:requestPayload?.customerDeletes, customerInference:requestPayload?.customerInference !== false });
      let backup;
      try { backup = createBackup(false); } catch (error) {
        backup = { ok: false, message: error.message || 'automatic backup failed' };
      }
      scheduleOrphanAttachmentCleanup();
      // 页面整份换掉数据（导入、恢复示例、撤销它们）时带 customerInference:false。
      laicaiSync.afterSave({ replaced:requestPayload?.customerInference === false });
      return send(res, 200, JSON.stringify({ ok: true, storageMode, ...result, backup }));
    }
    if (req.method === 'GET' && url.pathname === '/api/laicai-sync') {
      return send(res, 200, JSON.stringify(laicaiSync.status(url.searchParams.get('order') || '')));
    }
    if (req.method === 'POST' && url.pathname === '/api/laicai-sync/switch') {
      const body = await readJsonBody(req);
      if (typeof body.on !== 'boolean') throw httpError(400, '开关只能是开或关');
      return send(res, 200, JSON.stringify(laicaiSync.setOn(body.on)));
    }
    if (req.method === 'POST' && url.pathname === '/api/laicai-sync/trial') {
      await readJsonBody(req, {});
      return send(res, 200, JSON.stringify(await laicaiSync.trial()));
    }
    if (req.method === 'POST' && url.pathname === '/api/laicai-sync/answer') {
      return send(res, 200, JSON.stringify(laicaiSync.answer(await readJsonBody(req))));
    }
    if (req.method === 'POST' && url.pathname === '/api/laicai-sync/retry') {
      return send(res, 200, JSON.stringify(laicaiSync.retry(await readJsonBody(req, {}))));
    }
    if (req.method === 'GET' && url.pathname === '/api/subscriptions') {
      return send(res, 200, JSON.stringify(subscriptionStore().list()));
    }
    if (req.method === 'POST' && url.pathname === '/api/subscriptions/save') {
      const body = await readJsonBody(req);
      // baseUpdatedAt / restore travel next to the item; the store checks them for edits made elsewhere meanwhile.
      const item = body.item && typeof body.item === 'object' && !Array.isArray(body.item) ? { ...body.item } : body.item;
      if (item && typeof item === 'object') {
        delete item.baseUpdatedAt;
        delete item.restore;
        if (typeof body.baseUpdatedAt === 'string') item.baseUpdatedAt = body.baseUpdatedAt;
        else if (item.id && typeof item.updatedAt === 'string') item.baseUpdatedAt = item.updatedAt;
        if (body.restore === true) item.restore = true;
      }
      const result = subscriptionStore().save(item);
      return send(res, 200, JSON.stringify({ ...result, backup: automaticBackup() }));
    }
    if (req.method === 'POST' && url.pathname === '/api/subscriptions/delete') {
      const body = await readJsonBody(req);
      const result = subscriptionStore().remove(body);
      return send(res, 200, JSON.stringify({ ...result, backup: automaticBackup() }));
    }
    if (req.method === 'POST' && url.pathname === '/api/subscriptions/rate') {
      const body = await readJsonBody(req);
      const result = subscriptionStore().setRate(body);
      return send(res, 200, JSON.stringify({ ...result, backup: automaticBackup() }));
    }
    if (req.method === 'POST' && url.pathname === '/api/subscriptions/wallet') {
      const body = await readJsonBody(req);
      const result = subscriptionStore().setWallet(body);
      return send(res, 200, JSON.stringify({ ...result, backup: automaticBackup() }));
    }
    if (req.method === 'POST' && url.pathname === '/api/subscriptions/options') {
      const body = await readJsonBody(req);
      const result = subscriptionStore().setOptions(body);
      return send(res, 200, JSON.stringify({ ...result, backup: automaticBackup() }));
    }
    if (req.method === 'GET' && url.pathname === '/api/costs') {
      return send(res, 200, JSON.stringify(costStore().list()));
    }
    const costRoute = { '/api/costs/save':'save', '/api/costs/delete':'remove', '/api/costs/month':'setMonth', '/api/costs/save-many':'saveMany' }[url.pathname];
    if (req.method === 'POST' && costRoute) {
      const body = await readJsonBody(req);
      const result = costStore()[costRoute](body);
      return send(res, 200, JSON.stringify({ ...result, backup: automaticBackup() }));
    }
    if (req.method === 'GET' && url.pathname === '/api/my-tasks') {
      return send(res, 200, JSON.stringify(myTaskStore().list()));
    }
    const myTaskRoute = {
      '/api/my-tasks/save':'save', '/api/my-tasks/move':'move', '/api/my-tasks/delete':'remove', '/api/my-tasks/reschedule':'reschedule',
      '/api/my-tasks/columns/save':'saveColumn', '/api/my-tasks/columns/delete':'removeColumn',
      '/api/my-tasks/categories/rename':'renameCategory'
    }[url.pathname];
    if (req.method === 'POST' && myTaskRoute) {
      const body = await readJsonBody(req);
      const result = myTaskStore()[myTaskRoute](body);
      return send(res, 200, JSON.stringify({ ...result, backup: automaticBackup() }));
    }
    if (req.method === 'POST' && url.pathname === '/api/order-notification') {
      const body = await readJsonBody(req);
      return send(res, 200, JSON.stringify(await sendOrderNotification(body.orderId)));
    }
    if (req.method === 'GET' && url.pathname === '/api/order-notification') {
      return send(res, 200, JSON.stringify(orderNotificationStatus(url.searchParams.get('orderId'))));
    }
    if (req.method === 'GET' && url.pathname === '/api/daily-brief') {
      return send(res, 200, JSON.stringify(dailyBrief.status()));
    }
    if (req.method === 'POST' && url.pathname === '/api/daily-brief') {
      return send(res, 200, JSON.stringify(dailyBrief.plan(await readJsonBody(req))));
    }
    if (req.method === 'GET' && url.pathname === '/api/feishu-settings') {
      return send(res, 200, JSON.stringify(publicFeishuStatus()));
    }
    if (req.method === 'POST' && url.pathname === '/api/feishu-settings') {
      const body = await readJsonBody(req);
      writeFeishuSettings(feishuSettingsFile, {
        profile: typeof body.profile === 'string' ? body.profile : '',
        chatName: typeof body.chatName === 'string' ? body.chatName : '',
        chatId: typeof body.chatId === 'string' ? body.chatId : '',
        cliPath: typeof body.cliPath === 'string' ? body.cliPath : undefined
      });
      return send(res, 200, JSON.stringify(publicFeishuStatus()));
    }
    if (req.method === 'POST' && url.pathname === '/api/feishu-test') {
      await readJsonBody(req, {});
      try {
        return send(res, 200, JSON.stringify(await sendFeishuTestMessage()));
      } catch (error) {
        return send(res, 200, JSON.stringify({ ok: false, message: error.larkKind ? error.message : larkFailureText.generic, errorKind: error.larkKind || 'generic' }));
      }
    }
    // 合并 / 删除客户、导入、恢复示例前由页面调用：不受「一小时一次」限制，备份的是操作前的数据（页面先把手上的修改存完再调用）。
    if (req.method === 'POST' && url.pathname === '/api/backup-before-change') {
      const body = await readJsonBody(req, {});
      const reason = backupReasons.includes(body.reason) ? body.reason : 'change';
      const result = createBackup(true, { reason });
      return send(res, result.ok ? 200 : 503, JSON.stringify(result));
    }
    if (req.method === 'GET' && url.pathname === '/api/storage-usage') {
      return send(res, 200, JSON.stringify(await storageUsage()));
    }
    if (req.method === 'GET' && url.pathname === '/api/backups') {
      return send(res, 200, JSON.stringify(listBackups()));
    }
    if (req.method === 'POST' && url.pathname === '/api/backup-preview') {
      const body = await readJsonBody(req);
      return send(res, 200, JSON.stringify(backupPreview(body.name)));
    }
    if (req.method === 'POST' && url.pathname === '/api/restore-backup') {
      const body = await readJsonBody(req);
      return send(res, 200, JSON.stringify(restoreFromBackup(body.name)));
    }
    if (req.method === 'POST' && url.pathname === '/api/check-attachments') {
      const body = await readJsonBody(req);
      return send(res, 200, JSON.stringify(checkAttachmentUrls(body.urls)));
    }
    if (req.method === 'POST' && url.pathname === '/api/manual-backup') {
      const result = createBackup(true);
      return send(res, result.ok ? 200 : 503, JSON.stringify(result));
    }
    if (req.method === 'POST' && url.pathname === '/api/ui-prefs') {
      const body = await readJsonBody(req);
      uiPrefs.write(body.set);
      return send(res, 200, JSON.stringify({ ok:true }));
    }
    if (req.method === 'GET' && url.pathname === '/api/backup-settings') {
      return send(res, 200, JSON.stringify(backupSummary()));
    }
    if (req.method === 'POST' && url.pathname === '/api/backup-settings') {
      const body = await readJsonBody(req, {});
      return send(res, 200, JSON.stringify(setBackupDir(body.backupDir)));
    }
    if (req.method === 'POST' && url.pathname === '/api/choose-backup-folder') {
      const picked = await chooseBackupFolder();
      if (!picked.ok) return send(res, 200, JSON.stringify(picked));
      return send(res, 200, JSON.stringify(setBackupDir(picked.path)));
    }
    if (req.method === 'POST' && url.pathname === '/api/export-file') {
      const body = await readJsonBody(req);
      return send(res, 200, JSON.stringify(writeExportFile(body)));
    }
    if (req.method === 'POST' && url.pathname === '/api/open-data-folder') {
      ensureStorage();
      openDetached([supportDir]);
      return send(res, 200, JSON.stringify({ ok: true, path: supportDir }));
    }
    if (req.method === 'POST' && url.pathname === '/api/open-attachment-folder') {
      ensureStorage();
      const body = await readJsonBody(req);
      const target = attachmentTargetFromUrl(body.fileUrl);
      const folder = path.dirname(target);
      if (!folder.startsWith(path.resolve(attachmentsDir) + path.sep)) {
        return send(res, 400, JSON.stringify({ ok: false, message: 'unsupported folder' }));
      }
      openDetached([folder]);
      return send(res, 200, JSON.stringify({ ok: true, path: folder }));
    }
    if (req.method === 'POST' && url.pathname === '/api/delete-attachments') {
      ensureStorage();
      const body = await readJsonBody(req);
      const urls = Array.isArray(body.urls) ? body.urls : [];
      // If a retained backup cannot be read, fail closed rather than delete its images.
      const protectedRefs = retainedAttachmentRefs();
      let deleted = 0;
      urls.forEach(item => {
        try {
          const target = attachmentTargetFromUrl(item);
          if (!protectedRefs.has(target) && fs.existsSync(target)) {
            fs.unlinkSync(target);
            deleted += 1;
          }
        } catch (_) {}
      });
      return send(res, 200, JSON.stringify({ ok: true, deleted }));
    }
    if (req.method === 'POST' && url.pathname === '/api/attachments') {
      const body = await readJsonBody(req);
      return send(res, 200, JSON.stringify(await saveAttachmentImage(body)));
    }
    if (req.method === 'POST' && url.pathname === '/api/open-url') {
      const body = await readJsonBody(req);
      const target = String(body.url || '');
      let parsed;
      try { parsed = new URL(target); } catch (_) { return send(res, 400, JSON.stringify({ ok: false, message: 'unsupported url' })); }
      if (parsed.protocol !== 'https:' || !isAllowedTrackingHost(parsed.hostname)) {
        return send(res, 400, JSON.stringify({ ok: false, message: 'unsupported url' }));
      }
      await new Promise((resolve, reject) => {
        // 交给 open 的是解析过的地址（和白名单检查的是同一个），不是原始字符串。
        const child = spawn('/usr/bin/open', [parsed.href], { stdio: 'ignore' });
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error(`open exited ${code}`)));
      });
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (req.method === 'GET' && url.pathname === '/api/track') {
      const rawNumber = String(url.searchParams.get('number') || '');
      // 运单号最长也就三十来位：超长的不发给承运商；承运商只认这三家，不把调用方写的任意文字原样回显。
      if (rawNumber.length > 80) throw httpError(400, '运单号太长');
      const number = cleanTracking(rawNumber);
      if (!number) return send(res, 400, JSON.stringify({ ok: false, message: '缺少运单号' }));
      if (number.length > 40) throw httpError(400, '运单号太长');
      const requestedCarrier = String(url.searchParams.get('carrier') || '').trim();
      const knownCarrier = { dhl: 'DHL', fedex: 'FedEx', ups: 'UPS' }[requestedCarrier.toLowerCase()];
      if (requestedCarrier && !knownCarrier) throw httpError(400, '承运商只支持 DHL、FedEx、UPS');
      const carrier = knownCarrier || detectCarrier(number);
      let result;
      try {
        result = carrier === 'UPS'
          ? { ok: false, online: '官网', status: '待官网查询', message: 'UPS 单号已识别，请打开 UPS 官网查询实时轨迹。' }
          : carrier === 'FedEx' ? await queryFedExTracking(number) : await queryDhlTracking(number);
      } catch (error) {
        // 失败带归类代码：前端据此不覆盖上一次成功的结果、自动更新遇到限流就停掉这家。
        result = { ok: false, status: '待 API 查询', code: error.code || 'error', message: error.message || '物流查询失败，请检查 API 设置' };
        if (error.retryAfter) result.retryAfter = error.retryAfter;
      }
      return send(res, 200, JSON.stringify({ carrier, number, checkedAt: new Date().toISOString(), ...result }));
    }
    if (req.method === 'GET' && url.pathname === '/api/tracking-settings') {
      const settings = readTrackingSettings();
      return send(res, 200, JSON.stringify({
        ...settings,
        dhlApiKeySaved: Boolean(settings.dhlApiKey),
        fedexApiKeySaved: Boolean(settings.fedexApiKey),
        fedexApiSecretSaved: Boolean(settings.fedexApiSecret),
        dhlApiKeyMask: maskSecret(settings.dhlApiKey),
        fedexApiKeyMask: maskSecret(settings.fedexApiKey),
        fedexApiSecretMask: maskSecret(settings.fedexApiSecret),
        dhlApiKey: '',
        fedexApiKey: '',
        fedexApiSecret: ''
      }));
    }
    if (req.method === 'GET' && url.pathname === '/api/ai-settings') {
      return send(res, 200, JSON.stringify(publicAiSettings()));
    }
    if (req.method === 'GET' && url.pathname === '/api/pi-settings') {
      return send(res, 200, JSON.stringify({ ok:true, settings:readPiSettings() }));
    }
    if (req.method === 'POST' && url.pathname === '/api/pi-settings') {
      const body = await readJsonBody(req);
      assertSettingFields(body, piSettingLimits);
      return send(res, 200, JSON.stringify({ ok:true, settings:writePiSettings(body) }));
    }
    if (req.method === 'GET' && url.pathname === '/api/ai-usage') {
      try {
        return send(res, 200, JSON.stringify({ ok:true, ...aiUsageStore.read({page:url.searchParams.get('page'),model:url.searchParams.get('model') || '',endpointHost:url.searchParams.get('host') || ''}) }));
      } catch (_) {
        return send(res, 200, JSON.stringify({ ok:false, message:'AI 费用记录无法读取，原始记录已保留。' }));
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/ai-settings') {
      const body = await readJsonBody(req);
      assertSettingFields(body, aiSettingLimits);
      return send(res, 200, JSON.stringify(writeAiSettings(body)));
    }
    if (req.method === 'POST' && url.pathname === '/api/ai-chat') {
      const body = await readJsonBody(req);
      return send(res, 200, JSON.stringify(await queryAiChat(body)));
    }
    if (req.method === 'POST' && url.pathname === '/api/api-status') {
      const body = await readJsonBody(req, {});
      if (body.kind !== undefined && typeof body.kind !== 'string') throw httpError(400, 'kind 必须是文字');
      return send(res, 200, JSON.stringify(await checkApiStatus(String(body.kind || 'all'))));
    }
    if (req.method === 'POST' && url.pathname === '/api/tracking-settings') {
      const body = await readJsonBody(req);
      assertSettingFields(body, trackingSettingLimits);
      assertAutoRunTimes(body.autoRunTimes);
      const current = readTrackingSettings();
      const next = { ...body };
      if (!String(next.dhlApiKey || '').trim() && current.dhlApiKey) next.dhlApiKey = current.dhlApiKey;
      if (!String(next.fedexApiKey || '').trim() && current.fedexApiKey) next.fedexApiKey = current.fedexApiKey;
      if (!String(next.fedexApiSecret || '').trim() && current.fedexApiSecret) next.fedexApiSecret = current.fedexApiSecret;
      return send(res, 200, JSON.stringify(writeTrackingSettings(next)));
    }
    if (req.method === 'GET' && url.pathname === '/api/ecb-rates') {
      const result = await queryEcbHistoricalRates();
      return send(res, 200, JSON.stringify({ ok:true, ...result }));
    }
    if (req.method === 'GET' && url.pathname === '/api/usd-cny-rate') {
      const result = await queryUsdCnyRate();
      return send(res, 200, JSON.stringify({ ok:true, ...result }));
    }
    if (req.method === 'GET' && url.pathname === '/api/try-cny-rate') {
      const result = await queryTryCnyRate();
      return send(res, 200, JSON.stringify({ ok:true, ...result }));
    }
    return send(res, 404, JSON.stringify({ ok: false, message: 'not found' }));
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    const friendly = status >= 500 ? friendlySaveError(error) : null;
    return send(res, status, JSON.stringify({
      ok: false,
      message: friendly?.message || error.message || 'internal server error',
      ...(friendly ? { code: friendly.code, detail: String(error.message || '').slice(0, 200) } : {}),
      ...(error.publicDetails && typeof error.publicDetails === 'object' ? error.publicDetails : {}),
      ...(Number.isInteger(error.currentRevision) ? { currentRevision: error.currentRevision } : {})
    }), 'application/json; charset=utf-8', status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {});
  }
});

// 端口被占等监听错误：直接退出（非 0），Mac 壳换一个端口重试。以前这个错误被下面的 uncaughtException 接住，
// 进程还活着却没在监听，App 要白等 12 秒健康检查。
server.on('error', error => {
  console.error(`Server error: ${error.code || ''} ${error.message || error}`);
  if (!server.listening) process.exit(error.code === 'EADDRINUSE' ? 98 : 1);
});
server.listen(port, '127.0.0.1', () => {
  laicaiSync.resume();
  const target = `http://127.0.0.1:${port}/trade-order-system.html?token=${encodeURIComponent(apiToken)}#dashboard`;
  if (process.env.TRADE_APP_NO_OPEN !== '1') {
    openDetached([target]);
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => process.exit(1), 5000);
  forceExit.unref();
  // Saves are synchronous, so the database can be checkpointed right away; a request still being
  // received must not keep the WAL open until the host kills the process.
  let exitCode = 0;
  try {
    if (database) {
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      database.close();
      database = null;
    }
  } catch (error) {
    exitCode = 1;
    console.error(`Storage shutdown failed after ${signal}: ${error.message || error}`);
  }
  server.close(() => {
    clearTimeout(forceExit);
    process.exit(exitCode);
  });
  server.closeIdleConnections?.();
  setTimeout(() => server.closeAllConnections?.(), 1000).unref();
}

// 一个没接住的异常不该让整个服务退出（页面会只剩一个永远保存不了的窗口）：记下来，继续服务。
process.on('uncaughtException', error => {
  console.error(`Uncaught exception: ${error?.stack || error}`);
});
process.on('unhandledRejection', reason => {
  console.error(`Unhandled rejection: ${reason?.stack || reason}`);
});

// Mac 壳被强制退出或崩溃时不会来得及结束服务：父进程一没（被系统改挂到 launchd 下），服务自己收尾退出，
// 不再留下占着端口和数据库的孤儿进程。
if (process.env.TRADE_APP_EXIT_WITH_PARENT === '1') {
  const parentPid = process.ppid;
  setInterval(() => {
    if (process.ppid !== parentPid) {
      console.error(`Host app ${parentPid} is gone; shutting down`);
      shutdown('parent-exit');
    }
  }, 2000).unref();
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
