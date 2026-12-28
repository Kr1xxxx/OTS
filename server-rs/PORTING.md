# Porting the backend from Node to Rust

The server in `mac-app/*.js` becomes one program, `ots-server`, built from this folder. The page, the HTTP interface, the
database, the data folder and every rule stay as they are. This file is the list of what has to come over; the pull
request that ports a line ticks it, and the file goes away together with the Node code.

| Step | What | State |
|---|---|---|
| R0 | Tests can run against either program; `scripts/server-diff.js`; this list | done |
| R1 | The program: HTTP, request guard, login gate, page, attachments, lock, start and stop, database open | done |
| R2 | The stores, the settings, the WhatsApp host | done |
| R3 | Everything that goes out: carriers, exchange rates, Feishu, AI, TinyPNG, 来财 | done |
| R4 | State: read, save, attachments, backups, restore, export, migrations | done |
| R5 | Gate: every server test and the comparison run against the Rust program in CI | done |
| R6 | First release: Rust runs, Node is still in the app and takes over when Rust does not start | done |
| R7 | Second release, a week or more later: Node leaves the app | |

## Rules

- Port behaviour, do not improve it. A bug found on the way is fixed in Node first, in its own pull request.
- Until R7 a change to `mac-app/*.js` changes both programs.
- `node scripts/server-diff.js` starts two servers on two copies of one data folder, asks both the same and compares every
  answer (status, headers, body), every cell of the database with its storage class, every file with its permissions,
  what each printed and what each sent out. With `OTS_SERVER_BIN=<program>` the second one is that program; a step is
  done when its scenarios report nothing. `scripts/test-server-diff.js` runs Node against Node in `npm test`.
- `node scripts/rust-modules-diff.js` calls single functions in both programs with fixed and random arguments. It needs
  `cargo build --release --examples`. A new function that imitates JavaScript gets its line in
  `scripts/helpers/rust-modules-cases.js`.
- `server-rs/ported.json` lists the files of `mac-app/` that are ported in full. `npm run check` fails when one of them
  changes: the Rust twin changes in the same pull request, then `node scripts/rust-ported.js --write`.
- `OTS_SERVER_BIN=<program> npm test` runs the tests that start a server (`scripts/helpers/start-server.js`) against the
  program, and only those: the others never touch it.
- The program goes into `Contents/Resources` of the app or below. From `Contents/MacOS` it does not find the page, takes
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
- **Sizes of databases.** Two versions of SQLite pack the same rows differently: 3.55 (in the Rust program) keeps a whole number in
  a REAL column small after an `UPDATE`, 3.54 (in Node 22) writes 8 bytes. The values are the same, a file can be a page longer.
  The comparison therefore checks a size in an answer against the file it is about.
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
- **Ciphers.** rustls has neither CBC nor a key exchange with RSA, Node has both. A host that offers nothing else is out of reach
  from Rust. None of ours is one: on 2026-12-28 all eleven agreed, from a GitHub machine (`examples/handshake.rs`). The Bank of
  China speaks TLS 1.2 with ECDHE and GCM at best, ICBC too. The other way round, ICBC does not offer secure renegotiation, so OpenSSL 3
  and with it Node refuses it (`ERR_SSL_UNSAFE_LEGACY_RENEGOTIATION_DISABLED`); rustls never renegotiates and connects. With
  Rust the dollar rate is therefore the lower one of two banks, as it was meant to be, where Node had only the Bank of China.
- **Requests with work in between.** Node answers other requests while one waits for a carrier or a picture upload.
  Whatever holds the database must not wait for the network.

Known difference that stays: `fs.mkdirSync(dir, { recursive:true })` never returns for a folder below a path that says "no such
file" to `mkdir` although its parent exists (`/proc/x/y` on Linux). The Rust program answers with the error.

Also different, and nothing the page or the Mac app sends: a request line that names RTSP gets 400 instead of 404. Bodies go
out with a `Content-Length` and not in chunks, which no client can tell apart. A task whose `dueTime`, `repeat` or `repeatOn` is
`false` or 0 instead of a text: Node fails while writing (500) or keeps the text "0.0", Rust takes the field for blank.

In R3, for things no service has been seen to send: what the page or a carrier passes as the wrong type (a message to the AI
that is a text or a list, a list of events with holes, a time given as `true`) is read as if it were not there, where Node
spreads it or fails. A login answer that is `null` gives the sentence for a wrong answer, not a 500. Dates in words
("Nov 1, 2026 8:00 PM", "1/2/2026") from a carrier are shown as they come; V8 guesses at them. A page in Big5 is read by the
WHATWG table. Half a surrogate pair becomes U+FFFD on its way out, as in Node, and in error messages too. When several banks
fail, their reasons come in the order of the list and not in the order in which they failed. A certificate for another host is
refused with OpenSSL's first words, without the list of names. lark-cli gets the PATH of this server without Node's own folder
in front. The order sync settles an order without a usable id in the background and not before the answer to the switch.

In R4: a `backup-meta.json` that says `null` counts as none, where Node answers 500. An attachment address that begins with three
slashes or more is refused as in Node, some with another sentence. In base64 a character above U+00FF is passed over, as in Node
22.24; 22.23 takes its low byte. It can only come in with an Excel export that is not base64 at all.

Not covered by the comparison: the order of the orders in `GET /api/laicai-sync` (newest change first, then by id) and in one
call to 来财, because rows of one batch differ by a millisecond or not at all. `scripts/test-laicai-sync.js` holds the clock
and checks it; with `OTS_RUST_EXAMPLES=<folder>` that test drives the Rust sync (`examples/laicai_sync.rs`).

## Before the first release with Rust (R5)

- [x] Every server test and the comparison run against this program in CI (job `server-rs`). The Clock workflow adds nine
  thousand random steps every Sunday, other ones each time.
- [x] Databases go from Node to Rust and back: scenario `hand-over` in `scripts/helpers/server-diff-scenarios.js`.
- [x] The macOS smoke tests pass with the app built around it: job `test-macos (2)` puts it in the place of the bundled Node and
  runs `smoke-test-real-app.js` and `smoke-test-mac-bar.js`. `smoke-test-pi-pdf.js` starts no backend, so it stays as it is.
- [x] The built program shakes hands once with every host under "Hosts it talks to", without a key and without data
  (`cargo run --example handshake`, by hand, on a machine whose TLS no proxy ends). Several addresses get 250 ms each, as in
  Node, so a far host can fail once and answer the next time.

## The first release with Rust (R6)

The app carries both programs. `launchServer` in `main.swift` picks one, `BackendSwitch.swift` keeps what it has to remember
in `backend-switch.json` in the data folder:

- Before the first start on Rust, Node makes a backup (`server.js backup-before-rust`, 「换新后台前」, kept 90 days like every backup made before a
  step). No backup, no Rust: Node runs without a word, and the next start tries again (the next version, when the backup had not come to an end after a
  minute).
- Rust gets two tries to report the database ready. After that, or when it crashes later, or when the page cannot read the orders
  through it, Node takes over at once, a toast says so, and this version of the app stays with Node. The next version tries Rust
  again. Data that Node cannot read either is no fault of Rust: the page is read-only as before and nothing is noted.
- A panic answers its request with 500 and then ends the program (`TRADE_EXIT_ON_PANIC=1`), so that Node takes over instead of a
  backend with a poisoned lock. Being stopped from outside is no fault.
- Both ways are walked by `scripts/test-backend-handover.js` (the programs) and `scripts/smoke-test-backend-fallback.js` (the
  built app, macOS CI).

## How the program is built

- No async runtime: a thread per connection, HTTP/1.1 written by hand (`src/http.rs`) with Node's limits and its answers
  to broken requests. An HTTP crate would bring its own.
- `src/js/` holds what JavaScript does and Rust does not: text with lone surrogates (`JsStr`), JSON with Node's key order,
  number format and error messages, `Number()`, `toFixed`, local time, `encodeURIComponent`. Regular expressions that
  need JavaScript's rules go through the `regress` crate (`regex!`).
- The database sits behind one mutex. A route takes it for the synchronous part of its work and lets go before a request
  to another host, which is what Node's single thread amounts to.
- A number is bound to SQLite as REAL, always: `db::Bound` has no integer.
- Requests to others are written by hand too (`src/outbound.rs`): the bytes are the ones Node sends, one connection each. TLS is
  rustls with `ring`; the roots are Mozilla's, plus the file in `NODE_EXTRA_CA_CERTS`.
- The order sync and the daily brief are one background thread each. Neither holds the database during a request.
- A panic ends one request with 500 and leaves no open transaction behind; in the app the program ends after it (R6).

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

- [x] `POST /api/login/code`
- [x] `POST /api/login/logout`
- [x] `POST /api/login/verify`
- [x] `POST /api/ai-chat`
- [x] `POST /api/api-status`
- [x] `GET/POST /api/daily-brief`
- [x] `GET /api/ecb-rates`
- [x] `POST /api/feishu-test`
- [x] `GET /api/laicai-sync`
- [x] `POST /api/laicai-sync/answer`
- [x] `POST /api/laicai-sync/retry`
- [x] `POST /api/laicai-sync/switch`
- [x] `POST /api/laicai-sync/trial`
- [x] `GET/POST /api/order-notification`
- [x] `GET /api/track`
- [x] `GET /api/try-cny-rate`
- [x] `GET /api/usd-cny-rate`

### R4

A restore puts another database in place: `Storage.prepared` remembers by name which stores have had their upgrades, so
`open_file` empties it, or an old backup would be used without them (scenarios "old versions").

`scripts/fixtures/old-databases/` holds what each release since V3.85 with other tables left behind, one file per version of the
tables, made by those releases themselves (`scripts/make-old-databases.js`).

- [x] `POST /api/attachments`
- [x] `POST /api/backup-before-change`
- [x] `POST /api/backup-preview`
- [x] `GET/POST /api/backup-settings`
- [x] `GET /api/backups`
- [x] `POST /api/check-attachments`
- [x] `POST /api/choose-backup-folder`
- [x] `GET /api/data`
- [x] `POST /api/delete-attachments`
- [x] `POST /api/export-file`
- [x] `POST /api/manual-backup`
- [x] `POST /api/open-attachment-folder`
- [x] `POST /api/open-data-folder`
- [x] `POST /api/open-url`
- [x] `POST /api/restore-backup`
- [x] `GET /api/revision`
- [x] `POST /api/save`
- [x] `GET /api/storage-usage`

## Environment variables

- [x] `AI_API_KEY` (app-settings.js, server.js)
- [x] `DHL_API_KEY` (carrier-tracking.js)
- [x] `FEDEX_CLIENT_ID` (carrier-tracking.js)
- [x] `FEDEX_CLIENT_SECRET` (carrier-tracking.js)
- [x] `NVM_DIR` (feishu-notify.js)
- [x] `OTS_DHL_TRACKING_ENDPOINT` (carrier-tracking.js)
- [x] `OTS_FEDEX_API_HOST` (carrier-tracking.js)
- [x] `OTS_LARK_TIMEOUT_MS` (feishu-notify.js)
- [x] `TINIFY_API_KEY` (tinify.js)
- [x] `TRADE_ALLOW_SHARED_DATA_DIR` (server.js)
- [x] `TRADE_API_TOKEN` (server.js)
- [x] `TRADE_APP_DATA_DIR` (server.js, whatsapp-native-host.js)
- [x] `TRADE_APP_EXIT_WITH_PARENT` (server.js)
- [x] `TRADE_APP_NO_OPEN` (server.js)
- [x] `TRADE_APP_PORT` (server.js)
- [x] `TRADE_ATTACHMENT_CLEANUP_DELAY_MS` (server.js)
- [x] `TRADE_ATTACHMENT_CLEANUP_GAP_MS` (server.js)
- [x] `TRADE_EXPORT_DIR` (server.js)
- [x] `TRADE_EXPORT_NO_REVEAL` (server.js)
- [x] `TRADE_INSTANCE_NONCE` (server.js)
- [x] `TRADE_LAICAI_SYNC_DELAY_MS` (server.js)
- [x] `TRADE_LAICAI_URL` (server.js)
- [x] `TRADE_LARK_CLI` (feishu-notify.js)
- [x] `TRADE_LOGIN_ALLOWED_EMAILS` (server.js)
- [x] `TRADE_LOGIN_REQUIRED` (server.js)
- [x] `TRADE_RATES_OFFLINE` (server.js)
- [x] `TRADE_TINIFY_ENDPOINT` (server.js)
- [x] `OTS_TEST_RENAME_FAULT`, `OTS_TEST_CLOCK_OFFSET` (tests only: `scripts/helpers/rename-fault.js`, `scripts/helpers/shift-clock.js`)

## Tables

- [x] `cost_items` (cost-store.js)
- [x] `cost_months` (cost-store.js)
- [x] `laicai_sync_meta` (laicai-sync.js)
- [x] `laicai_sync_orders` (laicai-sync.js)
- [x] `my_tasks` (my-task-store.js)
- [x] `my_task_columns` (my-task-store.js)
- [x] `metadata` (server.js)
- [x] `orders` (server.js)
- [x] `customers` (server.js)
- [x] `tracking_lookups` (server.js)
- [x] `app_state` (server.js)
- [x] `notification_deliveries` (server.js)
- [x] `subscriptions` (subscription-store.js)
- [x] `subscription_deletions` (subscription-store.js)
- [x] `subscription_settings` (subscription-store.js)
- [x] `whatsapp_conversations` (whatsapp-store.js)
- [x] `whatsapp_messages` (whatsapp-store.js)

## Files in the data folder

- [x] `trade-order-system.sqlite` (WAL), `sqlite-storage.json` (which database belongs here), `migration-error.json`
- [x] `trade-order-data.json` (read once, before SQLite), `migration-archive/`
- [x] `server.lock`
- [x] `attachments/<order>/<name>`, `-thumb` copies
- [x] `backups/` or the chosen folder: `trade-order-data-<stamp>[-<database>][-before-<reason>][-<n>].sqlite`, `.sqlite.partial`,
      `.sqlite.attachments/`, `.sqlite.missing.json`; `backup-settings.json`, `backup-meta.json`
- [x] `restore-pending.json`, `restore-committed.json` and the files they name
- [x] `ai-settings.json`, `tracking-settings.json`, `pi-settings.json`, `feishu-settings.json`, `ui-prefs.json`, `ai-usage.json`,
      `daily-brief.json`
- [x] `exchange-rates-cache.json`, `usd-cny-rate-cache.json`, `try-cny-rate-cache.json`
- [x] `secrets/`: `ai-api-key`, `tinypng-api-key`, `tracking-credentials.json`, `company-login.json`
- [x] Exports go to the Downloads folder or `TRADE_EXPORT_DIR`
- [x] `ots-feishu-*`, a folder in the system's temporary one, for what lark-cli reads

## Timers

- [x] The app that started the server is gone: looked at every 2 s (`server.js`)
- [x] Stopping: connections closed after 1 s, forced exit after 5 s (`server.js`)
- [x] Pictures nobody uses: after a delay, then one backup at a time (`server.js`, `attachment-cleanup.js`)
- [x] Choosing a folder: 180 s (`server.js`)
- [x] The daily brief: looked at every 20 s (`daily-brief.js`)
- [x] The order sync: after a save, after a failure, every 5 minutes (`laicai-sync.js`)
- [x] lark-cli: `OTS_LARK_TIMEOUT_MS` (`feishu-notify.js`)
- [x] Outbound requests: idle and total time (`outbound-http.js`), 60 s for TinyPNG (`tinify.js`)

## Programs it starts

- [x] `/usr/bin/osascript` (choose a folder), `/usr/bin/open` (folders, links)
- [x] `ps` (who holds the lock)
- [x] `lark-cli`, and Node when lark-cli came through npm and is a script: the Node beside it, else one of the PATH or the usual folders
- [x] `sips` (a picture Feishu does not take)
- [x] Started by others: Chrome starts the WhatsApp host (`whatsapp-native-host.js`, becomes `ots-server whatsapp-host`)

## Hosts it talks to

- [x] `api-eu.dhl.com`, `apis.fedex.com`, `apis-sandbox.fedex.com` (`carrier-tracking.js`)
- [x] `www.boc.cn`, `papi.icbc.com.cn`, `www.ecb.europa.eu` (exchange rates)
- [x] `laicrm.com` (`company-login.js`, `laicai-sync.js`)
- [x] `api.tinify.com` (`tinify.js`)
- [x] The AI provider in the settings (`ai-chat.js`)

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

**`company-login.js`** (250 lines)

- [x] `normEmail`: trim, case
- [x] `loginError`
- [x] `emailHash`
- [x] `emailProblem`: slice, regex
- [x] `laicaiFailure`: number
- [x] `readAppVersion`: regex, file
- [x] `createCompanyLogin`
- [x] `problemOf`
- [x] `read`: slice, regex, json, file
- [x] `write`: json, file
- [x] `current`
- [x] `isOpen`
- [x] `forget`
- [x] `post`: json
- [x] `stillValid`
- [x] `status`
- [x] `requestCode`: number
- [x] `verify`: date, slice, regex
- [x] `logout`
- [x] `authorized`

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

- [x] `settleWithin`
- [x] `collectBody`
- [x] `decodeBody`
- [x] `requestText`: number, slice
- [x] `requestJsonResponse`: json

**`ecb-rates.js`** (61 lines)

- [x] `parseEcbHistoricalRates`: number, sort, regex
- [x] `createEcbRates`
- [x] `refreshEcbHistoricalRates`: date, json
- [x] `queryEcbHistoricalRates`: date, file

**`usd-cny-rate.js`** (179 lines)

- [x] `htmlCellText`: trim, regex
- [x] `htmlTableRows`: regex
- [x] `normalizePublishedAt`: slice, regex
- [x] `plausibleRate`
- [x] `parseBocBuyRate`: number, slice
- [x] `parseBocUsdBuyRate`
- [x] `parseJson`: json
- [x] `parseIcbcUsdBuyRate`: number, case
- [x] `beijingDay`: date, slice
- [x] `decodeHtml`: case, regex
- [x] `createBankRate`: date
- [x] `refresh`: date, slice, json
- [x] `query`: number, date, slice, file
- [x] `createUsdCnyRate`

**`try-cny-rate.js`** (43 lines)

- [x] `plausibleTryRate`
- [x] `parseBocTryBuyRate`
- [x] `parseEcbTryCnyRate`: regex
- [x] `perEuro`: number, regex
- [x] `createTryCnyRate`

**`carrier-tracking.js`** (381 lines)

- [x] `loopbackOverride`: trim, regex
- [x] `cleanTracking`: trim, case, regex
- [x] `detectCarrier`: regex
- [x] `standardLogisticsStatus`: trim, case, regex
- [x] `logisticsStatusFromDhl`: case
- [x] `formatApiTime`: date, slice
- [x] `pad`: slice
- [x] `normalizeTrackingEvents`
- [x] `dhlTrackingEvents`
- [x] `trackingFailure`: number, slice, regex
- [x] `logisticsStatusFromFedEx`: case
- [x] `fedexLocation`
- [x] `fedexDateTypeLabel`: case, regex
- [x] `uniqueTrackingEvents`
- [x] `fedexTrackingEvents`
- [x] `trackingCarrierStatusPatch`: date
- [x] `fedexApiHost`
- [x] `fedexCredentials`: trim
- [x] `createCarrierTracking`
- [x] `checkDhlApiStatus`: date, regex
- [x] `checkFedExApiStatus`: date
- [x] `queryDhlTracking`: date, trim, json
- [x] `fedexToken`: number, date, json
- [x] `queryFedExTracking`: date, trim, regex, json

**`feishu-notify.js`** (542 lines)

- [x] `localDateTime`: date
- [x] `pad`: slice
- [x] `notificationIdempotencyKey`: slice
- [x] `escapeLarkMarkdown`: trim, slice, regex
- [x] `orderNotificationAmount`: number, trim, case
- [x] `orderNotificationDetail`
- [x] `orderNotificationFields`
- [x] `text`: trim
- [x] `buildOrderNotificationMarkdown`
- [x] `dailyBriefSections`
- [x] `buildDailyBriefCard`: number
- [x] `larkFailure`
- [x] `larkCliCandidates`: number, sort, trim, slice, regex, file
- [x] `resolveLarkCli`: slice, regex, file
- [x] `larkCliEnv`: regex
- [x] `parseLarkCliResult`: trim, slice, json
- [x] `classifyLarkFailure`: number, slice, case, regex
- [x] `killLarkProcessTree`
- [x] `convertImageForLark`: file
- [x] `deliveryPublicFields`: date, json
- [x] `createFeishuNotifier`
- [x] `runLarkCli`: slice
- [x] `prepareNotificationImages`: regex, file
- [x] `readOrderNotificationContext`: trim, json, sql
- [x] `uploadLarkImage`
- [x] `deliveryPublicResult`
- [x] `orderNotificationStatus`: trim, sql
- [x] `sendOrderNotification`: date, sort, json, sql, file
- [x] `publicFeishuStatus`: sort, sql
- [x] `sendFeishuTestMessage`: date
- [x] `sendDailyBrief`: json

**`daily-brief.js`** (117 lines)

- [x] `localDay`: slice
- [x] `localTime`: slice
- [x] `text`: slice
- [x] `list`: slice
- [x] `normalizePlan`: regex
- [x] `createDailyBrief`: date
- [x] `write`: json
- [x] `ofToday`
- [x] `due`: date, file
- [x] `check`: date
- [x] `run`: date

**`ai-chat.js`** (113 lines)

- [x] `aiChatEndpoint`: trim, regex
- [x] `boundedAiMessages`: slice
- [x] `createAiChat`
- [x] `queryAiChat`: number, date, trim, regex, json
- [x] `checkAiApiStatus`: date

**`tinify.js`** (109 lines)

- [x] `createTinify`
- [x] `readTinifyApiKey`: trim, file
- [x] `tinifyUrlAllowed`
- [x] `requestBinaryResponse`: number
- [x] `optimizeAttachmentWithTinify`: number, slice, case, regex, json

**`laicai-sync.js`** (485 lines)

- [x] `(top of the file)`: date
- [x] `minutes`
- [x] `text`: trim
- [x] `isDraft`
- [x] `isDemoOrder`: regex
- [x] `isFormal`
- [x] `isQuote`
- [x] `day`: regex
- [x] `money`: number
- [x] `list`
- [x] `orderDetail`
- [x] `customerPayload`
- [x] `orderPayload`: slice, regex
- [x] `fingerprint`: json
- [x] `pictureUrls`
- [x] `pictureName`: slice
- [x] `parse`: json
- [x] `openStore`: regex, sql
- [x] `fromRow`
- [x] `orderFrom`: sort, json, sql
- [x] `createLaicaiSync`: date
- [x] `store`
- [x] `needStore`
- [x] `wait`
- [x] `quietly`
- [x] `fresh`
- [x] `markOld`
- [x] `mark`: slice, sql
- [x] `isOn`
- [x] `holdUntil`
- [x] `ready`
- [x] `ask`: number
- [x] `askOrders`: json
- [x] `takeBatch`: slice, json
- [x] `settle`
- [x] `sendOrders`: regex
- [x] `hasPicture`
- [x] `sendPicture`: sort, slice, file
- [x] `loop`
- [x] `run`
- [x] `runIn`
- [x] `plan`
- [x] `afterSave`: sql
- [x] `beforeRestore`
- [x] `afterRestore`: sql
- [x] `setOn`: sql
- [x] `sameNumber`
- [x] `view`: number
- [x] `waitingFor`
- [x] `status`
- [x] `answer`: number
- [x] `retry`
- [x] `trial`: number, date, slice, regex
- [x] `resume`

### R4

**`customer-ids.js`** (137 lines)

- [x] `validCustomerId`: regex
- [x] `newCustomerId`
- [x] `isRecord`
- [x] `fillCustomerIds`: sort
- [x] `fillCustomerIdsInDatabase`: json, sql
- [x] `databaseNeedsCustomerIds`: json, sql
- [x] `addCustomerIdsOnce`: regex, sql
- [x] `customerRenamesById`
- [x] `namesById`

**`state-diff.js`** (56 lines)

- [x] `payloadCounts`
- [x] `orderIndexById`
- [x] `diffStateData`
- [x] `payments`
- [x] `strip`: json
- [x] `profile`: slice, json

**`backup-names.js`** (56 lines)

- [x] `parseBackupName`: number, date, slice, regex
- [x] `isOtsBackupFile`: regex
- [x] `timestamp`: date
- [x] `pad`: slice
- [x] `backupsToRotate`: number, date, sort, slice

**`backup-attachments.js`** (65 lines)

- [x] `sameAttachment`
- [x] `createAttachmentCopier`
- [x] `place`: file

**`attachment-cleanup.js`** (68 lines)

- [x] `ordersOf`
- [x] `localUrl`
- [x] `attachmentKey`
- [x] `compressedSuccessors`
- [x] `replacedOriginalUrls`

**`storage-usage.js`** (176 lines)

- [x] `diskBytes`
- [x] `lstat`: file
- [x] `walk`: file
- [x] `folderBytes`
- [x] `inside`
- [x] `measureStorage`: date, file
- [x] `isThumb`: sort, slice, regex, file
- [x] `ownName`: regex

### `server.js`: R1 (start, lock, database, stop), R4 (state, attachments, backups), each route with its step

**`server.js`** (2256 lines)

- [x] `(top of the file)`: number, date, trim, slice, regex, file
- [x] `feishuConfig`: number
- [x] `loadBackupSettings`: trim, file
- [x] `prepareBackupDir`: file
- [x] `setBackupDir`: trim, file
- [x] `inside`: json, file
- [x] `chooseBackupFolder`: trim, regex
- [x] `exportDirectory`
- [x] `safeExportName`: trim, regex
- [x] `exportContent`: slice, regex
- [x] `writeExportFile`: slice, file
- [x] `ensureStorage`: file
- [x] `loadBackupSettingsOnce`
- [x] `emptyDataPayload`: date
- [x] `stripUnsafeAttachmentLinks`: regex
- [x] `openDetached`
- [x] `normalizeDataPayload`: date
- [x] `stateCounts`
- [x] `metadataValue`: sql
- [x] `setMetadata`: sql
- [x] `createDatabaseSchema`: regex, sql
- [x] `orderMoneyValue`: number, slice, json
- [x] `writeStateToDatabase`: number, date, trim, slice, regex, json, sql
- [x] `readStateFromDatabase`: sort, json, sql
- [x] `meta`: date, sql
- [x] `databaseIntegrity`: date, sql
- [x] `recentDatabaseIntegrity`: date
- [x] `databaseCounts`: number, sql
- [x] `archiveMigrationSource`: date, file
- [x] `hasPriorSqliteEvidence`: file
- [x] `writeStorageMarker`: date, json, file
- [x] `initializeStorage`: number, date, json, file
- [x] `giveCustomersIds`: number
- [x] `readCurrentPayload`
- [x] `currentStorageRevision`: number
- [x] `readCurrentPayloadWithRevision`: regex, sql
- [x] `friendlySaveError`: regex
- [x] `saveCurrentPayload`
- [x] `safeFilePart`: slice, case, regex
- [x] `extensionForMime`: regex
- [x] `availableFileName`: file
- [x] `parseImageDataUrl`: case, regex
- [x] `attachmentPublicUrl`: slice
- [x] `attachmentTargetFromUrl`: regex
- [x] `saveAttachmentImage`: slice, file
- [x] `collectAttachmentRefs`: file
- [x] `cleanupOrphanAttachments`: date, file
- [x] `walk`: file
- [x] `backupOrders`: json, sql
- [x] `removeReplacedOriginals`: slice, file
- [x] `removeEmptyDirsUnder`: number, file
- [x] `cleanupReplacedOriginals`: file
- [x] `scheduleOrphanAttachmentCleanup`: date
- [x] `backupAttachmentRefs`: json, sql
- [x] `retainedAttachmentRefs`: file
- [x] `previousBackupAttachmentsDir`: sort, file
- [x] `removeStaleBackupStaging`: date, regex, file
- [x] `copyBackupAttachments`: file
- [x] `missingAttachmentReport`: trim, json, sql, file
- [x] `missingAttachmentMessage`: slice
- [x] `friendlyStorageError`: regex
- [x] `databaseTag`: slice, case, regex, sql
- [x] `removeBackupFiles`: file
- [x] `createBackup`: date, regex, json, sql, file
- [x] `subscriptionStore`
- [x] `costStore`
- [x] `myTaskStore`
- [x] `costCount`
- [x] `automaticBackup`
- [x] `backupSummary`: number, sort, file
- [x] `storageUsage`
- [x] `noteThumbs`: trim, regex
- [x] `resolveBackupFile`: file
- [x] `tableCount`: number, sql
- [x] `listBackups`: number, sort, file
- [x] `openBackupReadOnly`: slice, sql
- [x] `backupPreview`: number, file
- [x] `restoreAttachmentStat`: slice, file
- [x] `attachmentDigest`: file
- [x] `mergeBackupAttachments`: file
- [x] `finishRestoreJournal`: regex, file
- [x] `restoreFromBackup`: number, date, json, sql, file
- [x] `checkAttachmentUrls`: slice, file
- [x] `isAllowedTrackingHost`: case
- [x] `checkApiStatus`: date, trim, slice, case, regex, json, file
- [x] `shutdown`: regex, sql
