# OTS engineering notes

Local macOS trade-order app. Four parts that ship together:

- `trade-order-system.html`: the whole frontend (CSS, markup, one large inline script). Canonical; never edit the copy inside a built app.
- `server-rs/`: the backend the app runs, `ots-server` (Rust): local HTTP server on loopback, SQLite.
- `mac-app/server.js` plus the modules next to it: the same backend in Node, still in the app for one release as the fallback, with `node:sqlite`. Every `.js` directly in `mac-app/` ships in the app; a server module loads only Node built-ins and `./` siblings (`npm run check` enforces it). New server code that does not need the server's own state goes into a module, and its tests `require` it instead of cutting functions out of `server.js`.
- `mac-app/native/`: Swift host (WKWebView window, starts the backend, in-app updater).

The repository is public. Business data, attachments, backups, settings files and API keys never go into Git, tests or fixtures; use made-up values.

## 总规则：替 Krix 做完，减少他的操作量

Krix（仓库主人）是残障人士，每一次点击、每一步手动操作对他都是负担。这条压过下面所有「可以问一下」的习惯：

- **你能做的就自己做完，不交给他。** 包括：合并 PR、发版、查 CI、看日志、重跑失败的 job、按审查意见改原来的 PR、关掉过时的旧 PR、删合并后的分支、清理分支、更新文档和项目记忆。不要让他去点按钮、复制命令、打开网页确认结果。
- **不问「要不要继续」「要不要合并」**，做完一步直接做下一步，最后一次说清结果。能用推荐方案往下走的就先按推荐做。
- **只有必须他本人做的才找他**：账号、密钥、登录授权；删除数据、文件、客户、订单前的确认；改外观和业务规则的选择（见文末「Ask the owner first」）。找他时一次说完，给最少的步骤和能直接点开的链接，选择题用选项卡片，不让他打字。
- 不确定一件事他能不能自己做、要不要他做时，按「Claude 来做」处理。

## 索引 (每次都要遵守)

@INDEX.md

1. 开工前先看 `INDEX.md`, 按场景只读 1 到 2 个文件, 不整库扫.
2. 动手改之前重新读要改的那个文件, 不靠记忆.
3. 增加, 删除, 改名, 移动了文件, 或文件里的章节变了: 同一次提交里更新 `INDEX.md`. 索引只写到文件夹那一层的 (代码, 日志, 每天增加的记录), 里面加减文件不用动它.
4. 负责人说了以后都要遵守的规定, 当次就写进对应的文件, 并确认索引能找到它. 库里要求走 PR 和审计的, 当次就开 PR.
5. 说 "做完了" 之前, 检查索引: 该进索引的新文件有没有写进去, 链接有没有断.
6. 往库里记东西: 规定和事实分开, 事实只留一份; 还没定的进待定清单; 没核实的标 "待确认".

## 负责人的要求 (每次都要遵守)

1. 开工前先读 `docs/requirements/README.md`, 再按里面的表读对应的那篇.
2. 负责人说了以后都要遵守的, 当次就记: 归到对应的类; 没有合适的类就新建一篇, 并在表里加一行.
3. 和旧要求冲突, 同一个人的以最近说的为准; 两个人不一样的, 放进待确认问他们.
4. 说 "做完了" 之前, 拿结果和读过的要求一条条对, 没做到的写明.

## Words on screen

The words the app shows follow `docs/glossary.md` (钱进来叫收款，钱出去叫付款). A new feature that needs a new word adds it to that table first. `npm run check` fails on the retired names marked ✗ there (`scripts/helpers/wording-check.js`); a regex that reads customers' own wording or an AI prompt may keep one with a 「用词检查放过」 comment on that line or the line above.

## Finding code in the page

`grep -n '^// #region' trade-order-system.html` lists the sections of the main script, about fifty, with their line numbers. Read the section, not the file. New code goes into the section it belongs to; a new section gets its own `// #region Name` and `// #endregion` lines (`npm run check` fails when they do not pair up).

The stylesheet has two layers and keeps them. The first `<style>` is the base layer (older rules, plain selectors). `<style id="ots-ui-v2">` and the smaller blocks after it (`#ots-form-v3`, `#ots-order-modal`) are the layer on top: their rules are written `html[data-theme] …`, and the prefix exists only to outrank the base rule for the same element. Declarations that could never apply have been deleted (proved rule by rule in #99, #101 and #102), so what is left in both layers is live; the layers are not merged because a move between them cannot be proved safe for every state in WebKit. In practice:

- To find a component's styles, grep its class name and read both layers. To change a property, change the declaration that wins today (usually the `html[data-theme]` one), not a base rule it overrides.
- New rules go into the top layer (the order dialog's into `#ots-order-modal`, the rest into `#ots-ui-v2`) with the `html[data-theme]` prefix. Add no rules to the base layer and no new `!important`.
- Merging one component's two layers into one rule set happens only inside a PR that changes that component's look on request, not as a refactor of its own.

The page stays one file on purpose. Splitting it into source files would put a build step in front of every test, the lint and the app build, and the gain would be navigation only: the scripts would still share one global scope, and Git already merges changes to different parts of one file.

## Before pushing

```sh
npm run lint    # ESLint over mac-app, scripts, the extension and every inline script of the page
npm run check   # version numbers agree, required files exist
npm test        # every scripts/test-*.js; set OTS_TEST_CONCURRENCY=2 on a small machine
```

The lint has no warnings level worth keeping: a finding is fixed or the rule is off. An unused top-level function in the page is dead code and fails the lint; the allowlist in `eslint.config.js` holds `nativeDialog` only, which the Swift host calls. A function kept alive for a test is still dead code: the test calls what the page calls.

A change to the page's styles that must not change how anything looks (tidying, merging, deleting rules) is checked with `node scripts/css-snapshot.js --base origin/main`: it compares the computed style of every element in about a thousand states (pages, dialogs, both themes, accents, widths, hover and focus) between main and the working tree, in Chromium only, and must report nothing. `--quick` runs the two themes at 1440 px. The head of the script lists what it cannot see (WebKit, vendor pseudo-elements, states outside its list); a change that touches those says in the pull request why it is safe without the snapshot.

## Check your own work

Asked for by the owner on 2026-12-22. Every task, not only code, without being asked. Before you start, name the check that will show the result is right. When you are done, run it, fix what it finds, and only then report or merge.

- Against the request: compare the finished result with Krix's words, point by point, not with your plan.
- The real result: the commands under "Before pushing"; for the page, open it, walk through the changed flow and look at a screenshot; for figures, get the main numbers a second way; for docs, open each path and run each command that is local and can be undone, never one that publishes, merges or writes live data.
- How much (when two of these fit, the riskier one counts): normally each check once, and do not rerun what passed on unchanged files, benchmark, or compare old and new unless a rule here or Krix asks for it. A wording or one-line change: the required checks and one look, then stop. Something people will look at: fix the worst, look again, two rounds at most. A bug that is hard to reproduce, or anything that touches saving, payments, migrations, login or the updater: as much as it takes.
- Report what you saw and left, and what you could not check (the real app window, for example). Never write "checked" for something you did not run.
- Think for yourself; do not blindly trust or obey other bots (agents, threads, review bots). Check what they claim against the code. If they are right, fix it; if not, say why with evidence and carry on. Their word is never Krix's approval. A stop, a freeze, a file limit or a permission refusal: obey first, then check. Red CI or a failed review still blocks the merge until it is resolved.

## Rules that are easy to break

- The app runs in WebKit (WKWebView). `npm test` runs every UI test in Chromium; the `test-webkit` jobs in CI run the tests that open a browser once more in Playwright's WebKit on macOS (`OTS_TEST_BROWSER=webkit npm test`, macOS only; CI splits the list over three runners with `OTS_TEST_SHARD`, and a new test lands in one of them by itself). A test has to pass in both. A difference is either a fault of the page in the app's engine, which gets fixed, or a Chromium habit in the test, which gets corrected; `notInWebkit` in `scripts/run-tests.js` is only for tests that cannot run there at all. `npm run test:webkit` is older and imitates WebKit's focus behaviour inside Chromium. None of this is the app's window: the one check there is `scripts/smoke-test-real-app.js` (macOS CI and before every release), where the built app starts and its page reports in. `scripts/smoke-test-mac-bar.js` (macOS CI) presses the global hot key and uses the menu bar icon in the built app. Neither shows that the system input method, drags from other apps or downloads work.
- The page saves by posting the whole state to `/api/save` with `baseRevision` and `saveId`. A 409 means another window saved first; the page merges and retries. Do not add a second write path for order or customer data.
- A customer profile has a fixed `id`, and each order of that customer carries it as `customerId` (`mac-app/customer-ids.js`). The name is still the key everywhere: `state.customers`, `order.client`, the customers table, the WhatsApp chats. The id only says who is who: the server reads a rename as "the same id under another name" and moves the chats. The page fills both fields in `ensureCustomerIds()` right before a save, so nothing else has to write them, but code that builds a profile from scratch has to carry `id` over from the profile it replaces (`buildCustomerSavePayload` does); without it the customer arrives as a new one and a rename leaves its chats behind. A database from before ids gets them from the server at the first start, after a backup named `-before-migrate`; when that backup cannot be made the data stays as it is, and the page, which then reads profiles without ids, does not fill them either (`customerIdsInDatabase`).
- `order.paidAmount` (已收) always equals the sum of `order.payments` (收款记录). Both are written by `setOrderPaid()` only; reading data aligns the payments to `paidAmount` once (`normalizeActiveOrder`), because app versions before the payments know only the total. An order from before them gets one payment marked `legacy`, with a fixed id and the order's own day, the same on every read. Two windows that each record a payment on one order are merged payment by payment (`macMergeOrderPayments`), and the page asks instead when both may mean the same money (equal amounts, or one side changed the total, whose payment id starts with `total-`); fields of a payment that the page does not know are kept.
- `order.items` (订单明细) never changes `order.amount`: deposits and 待收 follow the amount, so the page only shows the difference and Krix clicks 「用明细合计」. In both order forms and the drawer the items live in one hidden JSON field (`itemsJson`); the visible rows have no `name` and are redrawn when that field gets an `input` event, so code that sets it from outside dispatches one or calls `renderOrderItems()`.
- 「出 PI」 (region "Proforma invoice"): `piData()` decides what the customer reads, `piSheets()` lays it out in A4 sheets of 595 × 842 px inside a shadow root, and the `savePdf` message hands the finished HTML to `mac-app/native/…/PdfExport.swift`, where one CSS pixel is one PDF point. Only customer-facing fields go into `piData()` (no 备注, costs or logs), amounts are the real ones even while hidden on screen, and the total is always `order.amount` (no PI while it is 0). The company header and payment details live in `pi-settings.json` through `/api/pi-settings`, never in `state`, Git or tests. The real PDF comes out only on macOS: `scripts/smoke-test-pi-pdf.js` in CI keeps one as the `pi-pdf` artifact.
- Subscriptions (the 续费 page; the code still says subscriptions) live in their own SQLite tables behind `/api/subscriptions` (`mac-app/subscription-store.js`) and are never part of the state that `/api/save` writes: a whole-state save drops keys it does not know, and reports, export and import must not see them. The same holds for costs (`cost-store.js`) and Krix's own tasks (`my-task-store.js`). The search box and its results page list all three (Krix, 2026-12-25) from the page's own copies (`subscriptionState`, `costState`, `myTaskState`), and the dashboard shows the tasks due; none of them goes into `state`. SQLite backups include them.
- Profit (「利润」, 「这一单赚多少」, 设置 › 利润算法) is computed in one place, the first half of the page's Profit region: `orderProfit()` for one order, `profitYearData()` for a year, which sums the `lines` of `orderProfit`. All amounts there are integer cents of RMB. Nothing computed is stored; what is stored is `state.profitSettings`, `order.costGoods` / `costFreight` (RMB, key absent = not filled in, which is not 0) and `payments[].fee` (RMB, only when typed by hand). The page only reads costs and renewals, and shows 「—」 instead of a result while one of them has not been read. `scripts/test-profit-rules.js` recomputes a whole year a second way; a change of the rules changes both. The default fee rates are placeholders; Krix's real ones never go into Git.
- `<html>` is written with `data-theme="light"` and must keep it. The stylesheet assumes the attribute is always there: the newer rules are written `html[data-theme] …` and the older rules they override are deleted, so without it the page paints half-styled until the main script sets the real theme some 300 ms in (`scripts/test-static-theme-attr-ui.js`).
- The save engine's state is declared in one section of the page, "Save engine state and phases", with the list of phases. `macStorageMode` is one of `loading`, `ready`, `load-failed`, `conflict` and changes only through `macSetStorageMode()`; every successful save ends in `macSaveSettled()`. Ask `macSavePhase()`, `macIsReadOnly()` or `macStorageMode` instead of combining variables, and do not add another boolean for a new case: it is either a phase or it is not state. `scripts/test-save-phases-ui.js` walks every phase.
- An update counts as installed only when the page posts `appBooted` (last statement of the main script plus the first draw from the database, see `reportAppBooted`); otherwise the installer rolls back after 120 s. Keep `appScriptCompleted = true; reportAppBooted();` as the last statements of the main script.
- The app the owner runs asks for a company login first (`mac-app/company-login.js`: 来财's device API at laicrm.com mails the code, only addresses in `allowedEmails`). Until then the server answers 401 `login_required` to every `/api/*` route except `/api/login*` and `/api/ui-prefs`, and to `/attachments/`, so a new route is closed by default. The page holds its first reads back (`startAfterLogin`) and timed reads check `loginPending()`; the login page itself posts `appBooted` once `/api/health` is ok, or the first update to a version with the login would roll back. Tests and a server started by hand need no login; `TRADE_LOGIN_REQUIRED=1` turns it on (`scripts/test-company-login*.js`).
- Functions the Swift host calls by name must keep their names: `otsFlushBeforeQuit`, `flushPendingSave`, `otsBackupBeforeUpdate`, `otsUnsavedForms`, `nativeDialog`, `otsAppUpdateStatus`, `uiToast`, `setPage`, `otsUiZoomChanged`, `otsOpenTaskReminder`, `otsOpenDailyBrief`, `otsOpenDueOrder`, `otsRefreshMacBar`, `otsReadQuickTask`, `otsSaveQuickTask`, `otsFinishTask`, `otsHotKeyRefused`, `otsPdfDone`.
- The menu bar icon, its menu and the quick task box are drawn by Swift (`MenuBarItem.swift`, `QuickTaskPanel.swift`) and know nothing by themselves: the page sends the whole content after every change (`macBar` message, `syncMacBar()`), and Swift asks back through `askPage`, which always answers. With 「留在菜单栏」 on (the default) closing the window only hides it and the page keeps running, so nothing may take a closed window for a quit; ⌘Q and updates still go through `otsFlushBeforeQuit`. A hot key offered in the settings must be in `macBarHotKeys` (page) and `HotKey` (`MenuBarContent.swift`).
- The Swift host has no clock and listens to no system notification: the page looks at the time once a minute, and the host only asks it again before the menu opens. Its classes belong to the main thread, and Swift ends the app when macOS calls one of their methods on another thread, without a word from the compiler (V3.248 to V3.252 crashed at midnight that way). `npm run check` therefore refuses observers, timers, `assumeIsolated` and system callbacks without `@Sendable` in `mac-app/native` (`scripts/helpers/native-threads-check.js` says what to write instead). `scripts/smoke-test-midnight.js` (macOS CI) sets the clock to 23:59:50 and keeps the built app, its window closed, open past midnight.
- The daily brief is written by the page only (`dailyBrief(date)`): it hands macOS the coming seven mornings (`dailyBriefs` message) and, when Feishu is ticked, the server a plan it keeps in memory (`/api/daily-brief`, `mac-app/daily-brief.js` sends it once a day). A brief for a later day runs the reminder rules inside `onDay(date, …)`, so those rules read the clock through `ruleNow()`, not `new Date()`. Feishu stays off until Krix ticks it: the group sees customers, debts and wages. macOS keeps 64 pending notifications per app: 57 for tasks, 7 for briefs.
- Many tests pull a function out of the HTML by name and run it in `vm`. Renaming or moving a function means updating those tests in the same change.
- Tests must not depend on the current version number or on wall-clock dates. The Clock workflow (`.github/workflows/clock.yml`, Sundays on main) runs the whole suite as if it were the first of next month and the middle of the month after: `Date` in the test processes, the servers they start and the pages they open is moved there (`scripts/helpers/shift-clock.js`; tests that cannot run shifted are listed with their reason in `notWithShiftedClock` in `scripts/run-tests.js`). Red there means main has a date dependency, in a test or in the page, that will break within weeks: fix it in a pull request of its own, do not re-run until it passes. Locally: `OTS_TEST_NOW=2027-02-15T12:00:00Z npm test`.
- The backend exists twice until Node leaves the app (`server-rs/PORTING.md`: the steps, where JavaScript and Rust differ). The app runs `ots-server`; when that does not start or crashes, `main.swift` starts `server.js` on the bundled Node, says so once and stays with it until the next version (`BackendSwitch.swift`, `scripts/smoke-test-backend-fallback.js`). A test starts the server through `scripts/helpers/start-server.js`, never by its own `spawn`, so that it can run against either program. `node scripts/server-diff.js` asks two servers the same and compares answers, database, files and outbound calls; `test-server-diff.js` runs it with Node on both sides and fails for a route no scenario in `scripts/helpers/server-diff-scenarios.js` asks, so a new route gets one there. A file of `mac-app/` listed in `server-rs/ported.json` exists twice: change its Rust twin in the same pull request, then `node scripts/rust-ported.js --write` (`npm run check` fails until then). In `server-rs/`: `cargo clippy --all-targets -- -D warnings`, `cargo test`, `node scripts/rust-modules-diff.js`.
- Server tests take a free port from `scripts/helpers/free-port.js`; never a fixed one.
- `.node-version` is the Node the released app bundles and the Node CI runs. Changing it, `mac-app/prepare-node-runtime.sh` or `mac-app/AppIcon.icns` makes every user download the full update once instead of the small one; do it on purpose. The files a small update takes from the running app are listed in Info.plist under `OTSCarryOver` (written by the build script, read by `UpdatePolicy.carryOver`); a file belongs there only if its bytes are the same in nearly every release. `scripts/smoke-test-update.js` (macOS CI) updates the real app through both packages.

## Review before the merge

Chosen by Krix on 2026-12-27: of the 50 pull requests opened since 2026-12-22, 16 had been closed for a replacement after the review, and each replacement ran all of CI again.

- The thread that reviews a pull request does not open another one. It sends what it found (file and line, how to trigger it, the fix it suggests) to the thread that wrote the change, all in one message.
- The author's thread fixes it on the same branch and the same pull request, in one push. The reviewer then checks only what changed since, and that pull request is merged.
- A replacement is the exception: the author's thread cannot be reached or has stopped, or the branch cannot be saved. Its description says which.
- When V3.NN with a change Krix asked for is out, the thread that merged it tells him without being asked: the version, and what he will see.

## Versions and releases

- A pull request never changes `VERSION`. Several threads of work are open at once, and numbers claimed in branches collided.
- A change that should reach the installed app adds one file to `release-notes/next/` (see the README there): one to three short lines in Chinese on what the user will notice. The app shows them in the "发现新版本" dialog.
- After the merge, once CI has passed on main, the release workflow takes the next number (`scripts/prepare-release.js`), commits "Release V3.NN" to main as `github-actions[bot]`, builds and publishes. Pull main before continuing work: that commit is on it.
- A change that needs no release (tooling, tests, docs) adds no note, and nothing is published.
- A "Release V3.NN" commit on main only says the number was taken, not that the version shipped. The thread that merged the PR with the release note says "V3.NN 已发布" only once `releases/latest` has the tag `v3.NN` (or the `gate` and `mac` jobs of that Release run are green). A failed run opens an issue "V3.NN 发版失败" assigned to the owner, and the next successful publish of that version closes it.
- If a release build fails after the number was taken, re-run the failed job of that workflow run (or run the Release workflow by hand on main); do not bump again. If the re-run fails too, find the cause before trying again.

## Ask the owner first

- Changes to how the app looks (the UI spec is the reference for every dialog).
- Changes to business rules: stages, payments, what counts as paid.
