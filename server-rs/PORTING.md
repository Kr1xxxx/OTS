# Porting the backend from Node to Rust

The server in `mac-app/*.js` becomes one program, `ots-server`, built from this folder. The page, the HTTP interface, the
database, the data folder and every rule stay as they are. This file is the list of what has to come over; the pull
request that ports a line ticks it, and the file goes away together with the Node code.

| Step | What | State |
|---|---|---|
| R0 | Tests can run against either program; `scripts/server-diff.js`; this list | done |
| R1 | The program: HTTP, request guard, login gate, page, attachments, lock, start and stop, database open | done |
| R2 | The stores, the settings, the WhatsApp host | done |
| R3 | Everything that goes out: carriers, exchange rates, Feishu, AI, TinyPNG, 来财 | |
| R4 | State: read, save, attachments, backups, restore, export, migrations | |
| R5 | Gate: every server test and the comparison run against the Rust program in CI | |
| R6 | First release: Rust runs, Node is still in the app and takes over when Rust does not start | |
| R7 | Second release, a week or more later: Node leaves the app | |

## Rules

- Port behaviour, do not improve it. A bug found on the way is fixed in Node first, in its own pull request.
- Until R7 a change to `mac-app/*.js` changes both programs.
- `node scripts/server-diff.js` starts two servers on two copies of one data folder, asks both the same and compares every
  answer (status, headers, body), every cell of the database with its storage class, every file with its permissions,
  what each printed and what each sent out. With `OTS_SERVER_BIN=<program>` the second one is that program; a step is
  done when its scenarios report nothing. `scripts/test-server-diff.js` runs Node against Node in `npm test`.
- Before the last step not every route is there: the program answers 501, and `--partial` leaves such a request out on both
  sides. A fresh folder is prepared by the Node server first, because the first start imports a JSON file (R4).
- `node scripts/rust-modules-diff.js` calls single functions in both programs with fixed and random arguments. It needs
  `cargo build --release --examples`. A new function that imitates JavaScript gets its line in
  `scripts/helpers/rust-modules-cases.js`.
- `server-rs/ported.json` lists the files of `mac-app/` that are ported in full. `npm run check` fails when one of them
  changes: the Rust twin changes in the same pull request, then `node scripts/rust-ported.js --write`.
- `OTS_SERVER_BIN=<program> npm test` runs the server tests against the program (`scripts/helpers/start-server.js`).
- `ported.json` has no entry for a file that is ported in part (`server.js`, `company-login.js`): a change to what is ported
  there raises nothing but the comparison.
- R6: the program goes into `Contents/Resources` of the app or below. From `Contents/MacOS` it does not find the page, takes
  itself for a server started by hand and asks for no login.
- The program is started with the word `server.js` as an argument it ignores. The instance lock takes a process for a
  server only when that word is in its command line, and app versions already installed have to recognise the holder.

## What bites

- **JSON.** Keys that look like array indexes come first, in numeric order; the rest keep their order; a repeated key
  keeps its first place and its last value. Lone surrogates (`"\ud83d"`) survive. `5.0` is written `5`, `-0` is `0`,
  `1e400` becomes `null`, 1e21 is `1e+21`. The page saves unknown keys and expects them back.
- **Numbers in SQLite.** `node:sqlite` binds every JavaScript number as REAL: 5 in a TEXT column is `'5.0'`, in a column
  without a type it is real 5.0. Read back, integers are integers.
- **`Number(x)`** takes `' 12.5 '`, `'0x10'`, `'1e3'`, `''`, `null`, `true`, `[7]`; refuses `'1,200'`, `'1_000'`, `'５'`.
- **Rounding.** `(0.125).toFixed(2)` is `0.13`, `Math.round(-2.5)` is `-2`; the double is what counts, not its text.
- **Strings** count in UTF-16 units: `.length`, `.slice`, `<`, `.sort()`. `.trim()` takes U+FEFF and leaves U+0085.
  `toLowerCase()` turns `İ` into two characters.
- **Regular expressions.** Without the `u` flag `\d`, `\w`, `\b` are ASCII, `\s` is JavaScript's own list, `$` is the very end.
  The `regex` crate has no lookahead.
- **Dates.** `'2026-12-28 10:00'` is local, `'2026-12-28'` is UTC, `'2026-02-30'` rolls over or is invalid by form.
- **`__proto__`.** `object['__proto__'] = x` makes no key; `JSON.parse` does, and so does `{ ...object }`.
- **Order.** Objects, `Map` and `Set` keep insertion order; `sort` is stable.
- **HTTP.** Same headers in every answer, keep-alive, limits of 1, 16, 64 and 96 MB by route, what a wrong `Host` or
  `Origin` gets, what a request nobody finishes gets.
- **Files.** Written next to the target, `fsync`, renamed; 0600; pictures in backups are clones on APFS, else links or copies.
- **Outbound.** Same time limits, redirects, headers, decoding (gzip, deflate, br); Mozilla's roots; proxy variables ignored.
- **Requests with work in between.** Node answers other requests while one waits for a carrier or a picture upload.
  Whatever holds the database must not wait for the network.

Known difference that stays: `fs.mkdirSync(dir, { recursive:true })` never returns for a folder below a path that says "no such
file" to `mkdir` although its parent exists (`/proc/x/y` on Linux). The Rust program answers with the error.

Also different, and nothing the page or the Mac app sends: a request line that names RTSP gets 400 instead of 404. Bodies go
out with a `Content-Length` and not in chunks, which no client can tell apart. A task whose `dueTime`, `repeat` or `repeatOn` is
`false` or 0 instead of a text: Node fails while writing (500) or keeps the text "0.0", Rust takes the field for blank.

Not covered by the comparison yet: a chat with an AI provider (the address has to be https, so a stand-in needs a
certificate both programs accept; decided in R3).
Nor the order of the orders in `GET /api/laicai-sync` (newest change first, then by id) and in one call to 来财: rows of
one batch differ by a millisecond or not at all, so the comparison sorts them. It needs a test of its own in R3.

## How the program is built

- No async runtime: a thread per connection, HTTP/1.1 written by hand (`src/http.rs`) with Node's limits and its answers
  to broken requests. An HTTP crate would bring its own.
- `src/js/` holds what JavaScript does and Rust does not: text with lone surrogates (`JsStr`), JSON with Node's key order,
  number format and error messages, `Number()`, `toFixed`, local time, `encodeURIComponent`. Regular expressions that
  need JavaScript's rules go through the `regress` crate (`regex!`).
- The database sits behind one mutex. A route takes it for the synchronous part of its work and lets go before a request
  to another host, which is what Node's single thread amounts to.
- A number is bound to SQLite as REAL, always: `db::Bound` has no integer.
- A panic ends one request with 500, not the program, and leaves no open transaction behind.

## Routes

### R1

- [x] `GET /`
- [x] `GET /api/health`
- [x] `GET /api/login`
- [x] `POST /api/ui-prefs`
- [x] `GET /api/…`
- [x] `GET /attachments/…`
- [x] `GET /trade-order-system.html`

### R2

- [x] `GET/POST /api/ai-settings`
- [x] `GET /api/ai-usage`
- [x] `GET /api/costs`
- [x] `POST /api/costs/delete`
- [x] `POST /api/costs/month`
- [x] `POST /api/costs/save`
- [x] `POST /api/costs/save-many`
- [x] `GET/POST /api/feishu-settings`
- [x] `GET /api/my-tasks`
- [x] `POST /api/my-tasks/categories/rename`
- [x] `POST /api/my-tasks/columns/delete`
- [x] `POST /api/my-tasks/columns/save`
- [x] `POST /api/my-tasks/delete`
- [x] `POST /api/my-tasks/move`
- [x] `POST /api/my-tasks/reschedule`
- [x] `POST /api/my-tasks/save`
- [x] `GET/POST /api/pi-settings`
- [x] `GET /api/subscriptions`
- [x] `POST /api/subscriptions/delete`
- [x] `POST /api/subscriptions/options`
- [x] `POST /api/subscriptions/rate`
- [x] `POST /api/subscriptions/save`
- [x] `POST /api/subscriptions/wallet`
- [x] `GET/POST /api/tracking-settings`
- [x] `GET /api/whatsapp/messages`

### R3

- [ ] `POST /api/login/code`
- [ ] `POST /api/login/logout`
- [ ] `POST /api/login/verify`
- [ ] `POST /api/ai-chat`
- [ ] `POST /api/api-status`
- [ ] `GET/POST /api/daily-brief`
- [ ] `GET /api/ecb-rates`
- [ ] `POST /api/feishu-test`
- [ ] `GET /api/laicai-sync`
- [ ] `POST /api/laicai-sync/answer`
- [ ] `POST /api/laicai-sync/retry`
- [ ] `POST /api/laicai-sync/switch`
- [ ] `POST /api/laicai-sync/trial`
- [ ] `GET/POST /api/order-notification`
- [ ] `GET /api/track`
- [ ] `GET /api/try-cny-rate`
- [ ] `GET /api/usd-cny-rate`

### R4

A restore puts another database in place: `Storage.prepared` remembers by name which stores have had their upgrades, so it has
to be emptied there, or an old backup is used without them.

- [ ] `POST /api/attachments`
- [ ] `POST /api/backup-before-change`
- [ ] `POST /api/backup-preview`
- [ ] `GET/POST /api/backup-settings`
- [ ] `GET /api/backups`
- [ ] `POST /api/check-attachments`
- [ ] `POST /api/choose-backup-folder`
- [ ] `GET /api/data`
- [ ] `POST /api/delete-attachments`
- [ ] `POST /api/export-file`
- [ ] `POST /api/manual-backup`
- [ ] `POST /api/open-attachment-folder`
- [ ] `POST /api/open-data-folder`
- [ ] `POST /api/open-url`
- [ ] `POST /api/restore-backup`
- [x] `GET /api/revision`
- [ ] `POST /api/save`
- [ ] `GET /api/storage-usage`

## Environment variables

- [x] `AI_API_KEY` (app-settings.js, server.js)
- [ ] `DHL_API_KEY` (carrier-tracking.js)
- [ ] `FEDEX_CLIENT_ID` (carrier-tracking.js)
- [ ] `FEDEX_CLIENT_SECRET` (carrier-tracking.js)
- [x] `NVM_DIR` (feishu-notify.js)
- [ ] `OTS_DHL_TRACKING_ENDPOINT` (carrier-tracking.js)
- [ ] `OTS_FEDEX_API_HOST` (carrier-tracking.js)
- [ ] `OTS_LARK_TIMEOUT_MS` (feishu-notify.js)
- [ ] `TINIFY_API_KEY` (tinify.js)
- [x] `TRADE_ALLOW_SHARED_DATA_DIR` (server.js)
- [x] `TRADE_API_TOKEN` (server.js)
- [x] `TRADE_APP_DATA_DIR` (server.js, whatsapp-native-host.js)
- [x] `TRADE_APP_EXIT_WITH_PARENT` (server.js)
- [x] `TRADE_APP_NO_OPEN` (server.js)
- [x] `TRADE_APP_PORT` (server.js)
- [ ] `TRADE_ATTACHMENT_CLEANUP_DELAY_MS` (server.js)
- [ ] `TRADE_ATTACHMENT_CLEANUP_GAP_MS` (server.js)
- [ ] `TRADE_EXPORT_DIR` (server.js)
- [ ] `TRADE_EXPORT_NO_REVEAL` (server.js)
- [x] `TRADE_INSTANCE_NONCE` (server.js)
- [ ] `TRADE_LAICAI_SYNC_DELAY_MS` (server.js)
- [ ] `TRADE_LAICAI_URL` (server.js)
- [x] `TRADE_LARK_CLI` (feishu-notify.js)
- [x] `TRADE_LOGIN_ALLOWED_EMAILS` (server.js)
- [x] `TRADE_LOGIN_REQUIRED` (server.js)
- [ ] `TRADE_RATES_OFFLINE` (server.js)
- [ ] `TRADE_TINIFY_ENDPOINT` (server.js)
- [ ] `OTS_TEST_RENAME_FAULT`, `OTS_TEST_CLOCK_OFFSET` (tests only: `scripts/helpers/rename-fault.js`, `scripts/helpers/shift-clock.js`)

## Tables

- [x] `cost_items` (cost-store.js)
- [x] `cost_months` (cost-store.js)
- [ ] `laicai_sync_meta` (laicai-sync.js)
- [ ] `laicai_sync_orders` (laicai-sync.js)
- [x] `my_tasks` (my-task-store.js)
- [x] `my_task_columns` (my-task-store.js)
- [ ] `metadata` (server.js)
- [ ] `orders` (server.js)
- [ ] `customers` (server.js)
- [ ] `tracking_lookups` (server.js)
- [ ] `app_state` (server.js)
- [ ] `notification_deliveries` (server.js)
- [x] `subscriptions` (subscription-store.js)
- [x] `subscription_deletions` (subscription-store.js)
- [x] `subscription_settings` (subscription-store.js)
- [x] `whatsapp_conversations` (whatsapp-store.js)
- [x] `whatsapp_messages` (whatsapp-store.js)

## Files in the data folder

- [ ] `trade-order-system.sqlite` (WAL), `sqlite-storage.json` (which database belongs here), `migration-error.json`
- [ ] `trade-order-data.json` (read once, before SQLite), `migration-archive/`
- [x] `server.lock`
- [ ] `attachments/<order>/<name>`, `-thumb` copies
- [ ] `backups/` or the chosen folder: `trade-order-data-<stamp>[-<database>][-before-<reason>][-<n>].sqlite`, `.sqlite.partial`,
      `.sqlite.attachments/`, `.sqlite.missing.json`; `backup-settings.json`, `backup-meta.json`
- [ ] `restore-pending.json`, `restore-committed.json` and the files they name
- [ ] `ai-settings.json`, `tracking-settings.json`, `pi-settings.json`, `feishu-settings.json`, `ui-prefs.json`, `ai-usage.json`,
      `daily-brief.json`
- [ ] `exchange-rates-cache.json`, `usd-cny-rate-cache.json`, `try-cny-rate-cache.json`
- [ ] `secrets/`: `ai-api-key`, `tinypng-api-key`, `tracking-credentials.json`, `company-login.json`
- [ ] Exports go to the Downloads folder or `TRADE_EXPORT_DIR`
- [ ] `ots-feishu-*`, a folder in the system's temporary one, for what lark-cli reads

## Timers

- [x] The app that started the server is gone: looked at every 2 s (`server.js`)
- [x] Stopping: connections closed after 1 s, forced exit after 5 s (`server.js`)
- [ ] Pictures nobody uses: after a delay, then one backup at a time (`server.js`, `attachment-cleanup.js`)
- [ ] Choosing a folder: 180 s (`server.js`)
- [ ] The daily brief: looked at every 20 s (`daily-brief.js`)
- [ ] The order sync: after a save, after a failure, every 5 minutes (`laicai-sync.js`)
- [ ] lark-cli: `OTS_LARK_TIMEOUT_MS` (`feishu-notify.js`)
- [ ] Outbound requests: idle and total time (`outbound-http.js`), 60 s for TinyPNG (`tinify.js`)

## Programs it starts

- [ ] `/usr/bin/osascript` (choose a folder), `/usr/bin/open` (folders, links)
- [x] `ps` (who holds the lock)
- [ ] `lark-cli`: today found by path or through npm, where it is a script that runs on this very Node; needs its own answer (R3)
- [ ] `sips` (a picture Feishu does not take)
- [x] Started by others: Chrome starts the WhatsApp host (`whatsapp-native-host.js`, becomes `ots-server whatsapp-host`)

## Hosts it talks to

- [ ] `api-eu.dhl.com`, `apis.fedex.com`, `apis-sandbox.fedex.com` (`carrier-tracking.js`)
- [ ] `www.boc.cn`, `papi.icbc.com.cn`, `www.ecb.europa.eu` (exchange rates)
- [ ] `laicrm.com` (`company-login.js`, `laicai-sync.js`)
- [ ] `api.tinify.com` (`tinify.js`)
- [ ] The AI provider in the settings (`ai-chat.js`)

## Functions

The words after a name say what it does that JavaScript and Rust do differently (see "What bites").

### R1

**`request-guard.js`** (198 lines)

- [x] `securityHeaders`
- [x] `send`
- [x] `bodyLimitForRequest`
- [x] `readBody`: number
- [x] `jsonTooDeep`
- [x] `readJsonBody`: trim, json
- [x] `secretMatches`
- [x] `cookieValue`: trim, slice
- [x] `requestToken`: trim, regex
- [x] `validateFetchSite`: trim, case
- [x] `requestIsLoopback`: case
- [x] `requireJsonContentType`: trim, slice, case
- [x] `createRequestGuard`
- [x] `tokenMatches`
- [x] `requestIsAuthorized`
- [x] `requestHasPageSession`
- [x] `validateHost`: case
- [x] `validateOrigin`: trim, case
- [x] `healthProof`
- [x] `sessionCookieHeader`

**`instance-lock.js`** (69 lines)

- [x] `processAlive`
- [x] `processInfo`: number, trim, regex
- [x] `sleepSync`
- [x] `createInstanceLock`
- [x] `acquireInstanceLock`: number, date, regex, json, file
- [x] `releaseInstanceLock`: json, file

**`http-error.js`** (10 lines)

- [x] `httpError`

**`ui-prefs.js`** (59 lines)

- [x] `validEntry`: slice, regex
- [x] `pageWithPrefs`: regex, json
- [x] `createUiPrefs`
- [x] `read`: slice, file
- [x] `write`: slice, regex, json

**`file-store.js`** (43 lines)

- [x] `readJson`: json, file
- [x] `atomicWrite`: file
- [x] `verifyStorageMarker`: file

**`company-login.js`** (250 lines); what talks to 来财 comes in R3

- [x] `normEmail`: trim, case
- [ ] `loginError`
- [x] `emailHash`
- [x] `emailProblem`: slice, regex
- [ ] `laicaiFailure`: number
- [ ] `readAppVersion`: regex, file
- [x] `createCompanyLogin`
- [ ] `problemOf`
- [x] `read`: slice, regex, json, file
- [ ] `write`: json, file
- [x] `current`
- [x] `isOpen`
- [ ] `forget`
- [ ] `post`: json
- [ ] `stillValid`
- [x] `status`
- [ ] `requestCode`: number
- [ ] `verify`: date, slice, regex
- [ ] `logout`
- [ ] `authorized`

### R2

**`store-fields.js`** (61 lines)

- [x] `fail`
- [x] `stripControls`: regex
- [x] `bounded`: trim, slice
- [x] `decimal`: number, regex
- [x] `localDate`: date, slice
- [x] `addMonths`: number, date, slice
- [x] `validDate`: number, date, slice, regex
- [x] `isoDate`: date
- [x] `transaction`: date, regex, sql

**`subscription-store.js`** (444 lines)

- [x] `(top of the file)`: date, case
- [x] `isBuiltInMethod`: trim, case
- [x] `storedIconImage`: slice, regex
- [x] `cleanWallet`: number, date
- [x] `walletKeys`: slice
- [x] `validWalletKey`: regex
- [x] `storedWallets`: slice, json
- [x] `oneOf`
- [x] `cleanCycle`: number
- [x] `dayNumber`: number, date, slice
- [x] `cleanAnchorDay`
- [x] `isChargeDate`: number, slice
- [x] `cleanPriceChanges`: number, date, sort, slice
- [x] `cleanTerms`: number, date, slice
- [x] `cleanItem`: number, date, slice, case, regex, json
- [x] `parseJsonList`: json
- [x] `storedDate`: regex
- [x] `storedPriceChanges`
- [x] `fromRow`: regex, json
- [x] `currencyCheck`
- [x] `widenCurrencyCheck`: regex, sql
- [x] `createSubscriptionStore`: date, regex, sql
- [x] `setting`: sql
- [x] `writeSetting`: sql
- [x] `options`: json
- [x] `usdCnyRate`: number
- [x] `write`: sql
- [x] `conflict`: number, date, sort, slice, regex, json, sql

**`cost-store.js`** (240 lines)

- [x] `(top of the file)`: date
- [x] `addYears`: date, slice
- [x] `money`: number
- [x] `monthKey`: slice, regex
- [x] `bookOf`
- [x] `clickCount`: number, trim, regex
- [x] `cleanItem`: date, regex
- [x] `fromRow`
- [x] `createCostStore`: regex, sql
- [x] `write`: sql
- [x] `hasTable`: regex, sql
- [x] `nextStamp`: date, sql
- [x] `upsert`: sql
- [x] `conflict`
- [x] `months`: number, date, sort, slice, regex, sql

**`my-task-store.js`** (348 lines)

- [x] `(top of the file)`: date
- [x] `addDays`: date, slice
- [x] `isWeekend`: date
- [x] `validTurn`: slice, regex
- [x] `nextTurn`: slice
- [x] `blank`
- [x] `label`: trim
- [x] `cleanId`: regex
- [x] `noteText`: trim, slice, regex
- [x] `cleanSubtasks`: slice
- [x] `validPriority`
- [x] `cleanTask`: date, regex
- [x] `validTime`: date
- [x] `storedSubtasks`: json
- [x] `fromRow`: trim, regex
- [x] `compareText`
- [x] `inColumn`
- [x] `createMyTaskStore`: date, regex, sql
- [x] `write`: sql
- [x] `columns`: sort, trim, regex, sql
- [x] `writeColumns`: regex, sql
- [x] `all`: sort, slice, sql
- [x] `isColumn`
- [x] `statusOf`
- [x] `taskIn`
- [x] `checkRoom`: slice
- [x] `nextStamp`: date
- [x] `put`: json, sql
- [x] `drop`: sql
- [x] `renumber`: sql
- [x] `settle`
- [x] `settleStatus`: date
- [x] `withSpawned`
- [x] `conflict`: date, slice, sql

**`ai-usage-store.js`** (65 lines)

- [x] `createAiUsageStore`
- [x] `finiteCost`
- [x] `tokens`
- [x] `load`: json, file
- [x] `record`: number, date, slice, json
- [x] `read`: number, date, slice, json

**`app-settings.js`** (310 lines)

- [x] `settingText`: trim, slice
- [x] `assertSettingFields`: slice
- [x] `assertAutoRunTimes`: number, trim, slice, regex
- [x] `normalizeAiSettings`: regex
- [x] `aiEndpointIdentity`: case, regex
- [x] `assertSafeAiBaseUrl`: case
- [x] `normalizeTrackingSettings`: number, trim
- [x] `normalizePiSettings`
- [x] `text`: number, slice, regex
- [x] `maskSecret`: trim, slice
- [x] `withoutTrackingSecrets`
- [x] `createAppSettings`
- [x] `readAiApiKey`: trim, file
- [x] `writeAiApiKey`: trim, file
- [x] `migrateLegacyAiApiKey`: trim, json, file
- [x] `publicAiSettings`
- [x] `readAiSettings`: file
- [x] `writeAiSettings`: trim, json
- [x] `readTrackingSecrets`: trim, file
- [x] `migrateLegacyTrackingSecrets`: trim, json, file
- [x] `readTrackingSettings`: file
- [x] `writeTrackingSettings`: json
- [x] `readPiSettings`: file
- [x] `writePiSettings`: regex, json

**`feishu-settings.js`** (107 lines)

- [x] `unavailable`
- [x] `validateFeishuSettings`: trim, slice, regex
- [x] `readFeishuSettings`: number, regex, json, file
- [x] `writeFeishuSettings`
- [x] `text`: trim, json, file

**`whatsapp-store.js`** (152 lines)

- [x] `fail`
- [x] `bounded`: trim, slice
- [x] `phoneKey`: trim, slice, regex
- [x] `conversationKey`: regex
- [x] `createWhatsAppStore`: regex, sql
- [x] `write`: sql
- [x] `exists`: sql
- [x] `findConversation`: number, date, sort, trim, slice, case, json, sql
- [x] `moveWhatsAppChats`: sql
- [x] `renameWhatsAppCustomer`
- [x] `renameWhatsAppCustomers`

**`whatsapp-native-host.js`** (61 lines)

- [x] `reply`: slice, json
- [x] `requireStableDatabase`: slice, regex, sql, file

### R3

**`outbound-http.js`** (110 lines)

- [ ] `settleWithin`
- [ ] `collectBody`
- [ ] `decodeBody`
- [ ] `requestText`: number, slice
- [ ] `requestJsonResponse`: json

**`ecb-rates.js`** (61 lines)

- [ ] `parseEcbHistoricalRates`: number, sort, regex
- [ ] `createEcbRates`
- [ ] `refreshEcbHistoricalRates`: date, json
- [ ] `queryEcbHistoricalRates`: date, file

**`usd-cny-rate.js`** (179 lines)

- [ ] `htmlCellText`: trim, regex
- [ ] `htmlTableRows`: regex
- [ ] `normalizePublishedAt`: slice, regex
- [ ] `plausibleRate`
- [ ] `parseBocBuyRate`: number, slice
- [ ] `parseBocUsdBuyRate`
- [ ] `parseJson`: json
- [ ] `parseIcbcUsdBuyRate`: number, case
- [ ] `beijingDay`: date, slice
- [ ] `decodeHtml`: case, regex
- [ ] `createBankRate`: date
- [ ] `refresh`: date, slice, json
- [ ] `query`: number, date, slice, file
- [ ] `createUsdCnyRate`

**`try-cny-rate.js`** (43 lines)

- [ ] `plausibleTryRate`
- [ ] `parseBocTryBuyRate`
- [ ] `parseEcbTryCnyRate`: regex
- [ ] `perEuro`: number, regex
- [ ] `createTryCnyRate`

**`carrier-tracking.js`** (381 lines)

- [ ] `loopbackOverride`: trim, regex
- [ ] `cleanTracking`: trim, case, regex
- [ ] `detectCarrier`: regex
- [ ] `standardLogisticsStatus`: trim, case, regex
- [ ] `logisticsStatusFromDhl`: case
- [ ] `formatApiTime`: date, slice
- [ ] `pad`: slice
- [ ] `normalizeTrackingEvents`
- [ ] `dhlTrackingEvents`
- [ ] `trackingFailure`: number, slice, regex
- [ ] `logisticsStatusFromFedEx`: case
- [ ] `fedexLocation`
- [ ] `fedexDateTypeLabel`: case, regex
- [ ] `uniqueTrackingEvents`
- [ ] `fedexTrackingEvents`
- [ ] `trackingCarrierStatusPatch`: date
- [ ] `fedexApiHost`
- [ ] `fedexCredentials`: trim
- [ ] `createCarrierTracking`
- [ ] `checkDhlApiStatus`: date, regex
- [ ] `checkFedExApiStatus`: date
- [ ] `queryDhlTracking`: date, trim, json
- [ ] `fedexToken`: number, date, json
- [ ] `queryFedExTracking`: date, trim, regex, json

**`feishu-notify.js`** (542 lines)

- [ ] `localDateTime`: date
- [ ] `pad`: slice
- [ ] `notificationIdempotencyKey`: slice
- [ ] `escapeLarkMarkdown`: trim, slice, regex
- [ ] `orderNotificationAmount`: number, trim, case
- [ ] `orderNotificationDetail`
- [ ] `orderNotificationFields`
- [ ] `text`: trim
- [ ] `buildOrderNotificationMarkdown`
- [ ] `dailyBriefSections`
- [ ] `buildDailyBriefCard`: number
- [ ] `larkFailure`
- [ ] `larkCliCandidates`: number, sort, trim, slice, regex, file
- [ ] `resolveLarkCli`: slice, regex, file
- [ ] `larkCliEnv`: regex
- [ ] `parseLarkCliResult`: trim, slice, json
- [ ] `classifyLarkFailure`: number, slice, case, regex
- [ ] `killLarkProcessTree`
- [ ] `convertImageForLark`: file
- [ ] `deliveryPublicFields`: date, json
- [ ] `createFeishuNotifier`
- [ ] `runLarkCli`: slice
- [ ] `prepareNotificationImages`: regex, file
- [ ] `readOrderNotificationContext`: trim, json, sql
- [ ] `uploadLarkImage`
- [ ] `deliveryPublicResult`
- [ ] `orderNotificationStatus`: trim, sql
- [ ] `sendOrderNotification`: date, sort, json, sql, file
- [ ] `publicFeishuStatus`: sort, sql
- [ ] `sendFeishuTestMessage`: date
- [ ] `sendDailyBrief`: json

**`daily-brief.js`** (117 lines)

- [ ] `localDay`: slice
- [ ] `localTime`: slice
- [ ] `text`: slice
- [ ] `list`: slice
- [ ] `normalizePlan`: regex
- [ ] `createDailyBrief`: date
- [ ] `write`: json
- [ ] `ofToday`
- [ ] `due`: date, file
- [ ] `check`: date
- [ ] `run`: date

**`ai-chat.js`** (113 lines)

- [ ] `aiChatEndpoint`: trim, regex
- [ ] `boundedAiMessages`: slice
- [ ] `createAiChat`
- [ ] `queryAiChat`: number, date, trim, regex, json
- [ ] `checkAiApiStatus`: date

**`tinify.js`** (109 lines)

- [ ] `createTinify`
- [ ] `readTinifyApiKey`: trim, file
- [ ] `tinifyUrlAllowed`
- [ ] `requestBinaryResponse`: number
- [ ] `optimizeAttachmentWithTinify`: number, slice, case, regex, json

**`laicai-sync.js`** (485 lines)

- [ ] `(top of the file)`: date
- [ ] `minutes`
- [ ] `text`: trim
- [ ] `isDraft`
- [ ] `isDemoOrder`: regex
- [ ] `isFormal`
- [ ] `isQuote`
- [ ] `day`: regex
- [ ] `money`: number
- [ ] `list`
- [ ] `orderDetail`
- [ ] `customerPayload`
- [ ] `orderPayload`: slice, regex
- [ ] `fingerprint`: json
- [ ] `pictureUrls`
- [ ] `pictureName`: slice
- [ ] `parse`: json
- [ ] `openStore`: regex, sql
- [ ] `fromRow`
- [ ] `orderFrom`: sort, json, sql
- [ ] `createLaicaiSync`: date
- [ ] `store`
- [ ] `needStore`
- [ ] `wait`
- [ ] `quietly`
- [ ] `fresh`
- [ ] `markOld`
- [ ] `mark`: slice, sql
- [ ] `isOn`
- [ ] `holdUntil`
- [ ] `ready`
- [ ] `ask`: number
- [ ] `askOrders`: json
- [ ] `takeBatch`: slice, json
- [ ] `settle`
- [ ] `sendOrders`: regex
- [ ] `hasPicture`
- [ ] `sendPicture`: sort, slice, file
- [ ] `loop`
- [ ] `run`
- [ ] `runIn`
- [ ] `plan`
- [ ] `afterSave`: sql
- [ ] `beforeRestore`
- [ ] `afterRestore`: sql
- [ ] `setOn`: sql
- [ ] `sameNumber`
- [ ] `view`: number
- [ ] `waitingFor`
- [ ] `status`
- [ ] `answer`: number
- [ ] `retry`
- [ ] `trial`: number, date, slice, regex
- [ ] `resume`

### R4

**`customer-ids.js`** (137 lines)

- [ ] `validCustomerId`: regex
- [ ] `newCustomerId`
- [ ] `isRecord`
- [ ] `fillCustomerIds`: sort
- [ ] `fillCustomerIdsInDatabase`: json, sql
- [ ] `databaseNeedsCustomerIds`: json, sql
- [ ] `addCustomerIdsOnce`: regex, sql
- [ ] `customerRenamesById`
- [ ] `namesById`

**`state-diff.js`** (56 lines)

- [ ] `payloadCounts`
- [ ] `orderIndexById`
- [ ] `diffStateData`
- [ ] `payments`
- [ ] `strip`: json
- [ ] `profile`: slice, json

**`backup-names.js`** (56 lines)

- [ ] `parseBackupName`: number, date, slice, regex
- [ ] `isOtsBackupFile`: regex
- [ ] `timestamp`: date
- [ ] `pad`: slice
- [ ] `backupsToRotate`: number, date, sort, slice

**`backup-attachments.js`** (65 lines)

- [ ] `sameAttachment`
- [ ] `createAttachmentCopier`
- [ ] `place`: file

**`attachment-cleanup.js`** (68 lines)

- [ ] `ordersOf`
- [ ] `localUrl`
- [ ] `attachmentKey`
- [ ] `compressedSuccessors`
- [ ] `replacedOriginalUrls`

**`storage-usage.js`** (176 lines)

- [ ] `diskBytes`
- [ ] `lstat`: file
- [ ] `walk`: file
- [ ] `folderBytes`
- [ ] `inside`
- [ ] `measureStorage`: date, file
- [ ] `isThumb`: sort, slice, regex, file
- [ ] `ownName`: regex

### `server.js`: R1 (start, lock, database, stop), R4 (state, attachments, backups), each route with its step

**`server.js`** (2256 lines)

- [ ] `(top of the file)`: number, date, trim, slice, regex, file
- [ ] `feishuConfig`: number
- [x] `loadBackupSettings`: trim, file
- [x] `prepareBackupDir`: file
- [ ] `setBackupDir`: trim, file
- [ ] `inside`: json, file
- [ ] `chooseBackupFolder`: trim, regex
- [ ] `exportDirectory`
- [ ] `safeExportName`: trim, regex
- [ ] `exportContent`: slice, regex
- [ ] `writeExportFile`: slice, file
- [x] `ensureStorage`: file
- [x] `loadBackupSettingsOnce`
- [ ] `emptyDataPayload`: date
- [ ] `stripUnsafeAttachmentLinks`: regex
- [x] `openDetached`
- [ ] `normalizeDataPayload`: date
- [ ] `stateCounts`
- [x] `metadataValue`: sql
- [x] `setMetadata`: sql
- [x] `createDatabaseSchema`: regex, sql
- [ ] `orderMoneyValue`: number, slice, json
- [ ] `writeStateToDatabase`: number, date, trim, slice, regex, json, sql
- [ ] `readStateFromDatabase`: sort, json, sql
- [ ] `meta`: date, sql
- [x] `databaseIntegrity`: date, sql
- [x] `recentDatabaseIntegrity`: date
- [x] `databaseCounts`: number, sql
- [ ] `archiveMigrationSource`: date, file
- [x] `hasPriorSqliteEvidence`: file
- [x] `writeStorageMarker`: date, json, file
- [ ] `initializeStorage`: number, date, json, file
- [ ] `giveCustomersIds`: number
- [ ] `readCurrentPayload`
- [x] `currentStorageRevision`: number
- [ ] `readCurrentPayloadWithRevision`: regex, sql
- [x] `friendlySaveError`: regex
- [ ] `saveCurrentPayload`
- [ ] `safeFilePart`: slice, case, regex
- [ ] `extensionForMime`: regex
- [ ] `availableFileName`: file
- [ ] `parseImageDataUrl`: case, regex
- [ ] `attachmentPublicUrl`: slice
- [x] `attachmentTargetFromUrl`: regex
- [ ] `saveAttachmentImage`: slice, file
- [ ] `collectAttachmentRefs`: file
- [ ] `cleanupOrphanAttachments`: date, file
- [ ] `walk`: file
- [ ] `backupOrders`: json, sql
- [ ] `removeReplacedOriginals`: slice, file
- [ ] `removeEmptyDirsUnder`: number, file
- [ ] `cleanupReplacedOriginals`: file
- [ ] `scheduleOrphanAttachmentCleanup`: date
- [ ] `backupAttachmentRefs`: json, sql
- [ ] `retainedAttachmentRefs`: file
- [ ] `previousBackupAttachmentsDir`: sort, file
- [ ] `removeStaleBackupStaging`: date, regex, file
- [ ] `copyBackupAttachments`: file
- [ ] `missingAttachmentReport`: trim, json, sql, file
- [ ] `missingAttachmentMessage`: slice
- [ ] `friendlyStorageError`: regex
- [ ] `databaseTag`: slice, case, regex, sql
- [ ] `removeBackupFiles`: file
- [ ] `createBackup`: date, regex, json, sql, file
- [ ] `subscriptionStore`
- [ ] `costStore`
- [ ] `myTaskStore`
- [ ] `costCount`
- [ ] `automaticBackup`
- [ ] `backupSummary`: number, sort, file
- [ ] `storageUsage`
- [ ] `noteThumbs`: trim, regex
- [ ] `resolveBackupFile`: file
- [ ] `tableCount`: number, sql
- [ ] `listBackups`: number, sort, file
- [ ] `openBackupReadOnly`: slice, sql
- [ ] `backupPreview`: number, file
- [ ] `restoreAttachmentStat`: slice, file
- [ ] `attachmentDigest`: file
- [ ] `mergeBackupAttachments`: file
- [ ] `finishRestoreJournal`: regex, file
- [ ] `restoreFromBackup`: number, date, json, sql, file
- [ ] `checkAttachmentUrls`: slice, file
- [ ] `isAllowedTrackingHost`: case
- [ ] `checkApiStatus`: date, trim, slice, case, regex, json, file
- [ ] `shutdown`: regex, sql
