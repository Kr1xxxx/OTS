---
title: OTS 索引
audience: agent
when_to_read: 每次进这个库的第一步
depends_on: []
updated: 2027-01-01
---

# OTS 索引

Mac 上用的外贸订单和客户管理软件, 仓库主人自己每天在用. 网页界面, 本机后台, Mac 外壳三部分一起发布, 另有一个 WhatsApp 插件. 本库公开.
负责人: 仓库主人. 索引规则: 照 2027-01-01 版做, 规则正本在哪问负责人.
先读本页, 再按要改的功能只打开对应的文件夹. 规矩在 `CLAUDE.md`, 负责人的长期要求在 `docs/requirements/README.md`, 这里只指路.

## 怎么跑

| 要做什么 | 命令或文件 |
| --- | --- |
| 安装 | `npm ci`; 第一次跑界面测试前还要 `npm run test:install-browser` (没试过). 要装什么软件看 `README.md` 的 Requirements |
| 本地运行 | `npm start`. 必须先指定一个空的数据文件夹, 不然会打开真实数据: 照 `README.md` 的 Safe local development |
| 改完必跑 | `npm run lint` 和 `npm run check` |
| 测试 | 一部分: `node scripts/run-tests.js 名字里的词`. 全套: `npm test` (要跑很久, 平时交给 CI) |
| 后台 Rust 版的检查 | 命令在 `CLAUDE.md`, 搜 `cargo clippy` (没试过) |
| 打包 Mac 软件 | `./mac-app/build-native-mac-app.sh` (只能在 Mac 上跑, 没试过) |
| 发布 | 合并后自动发, 不用问负责人, 不自己改版本号. 做法: `CLAUDE.md` 的 Versions and releases, `release-notes/next/README.md` |

## 想改什么, 看哪里

界面全在 `trade-order-system.html` 一个文件里, 几万行, 不要整个读. 先跑 `grep -n '^// #region' trade-order-system.html` 列出各节和行号, 再只读那一节. 下表 "页面" 后面的词就是节名, 直接搜. 样式怎么找: `CLAUDE.md` 的 Finding code in the page.
后台每个功能有两份: `mac-app/` 里的 Node 版和 `server-rs/src/` 里的 Rust 版, 改一份就要改另一份. 谁对谁: `server-rs/ported.json`.

| 想改的功能 | 位置 | 注意 |
| --- | --- | --- |
| 工作台, 数字卡, 看板 | 页面 `Dashboard: stats`, `Dashboard KPIs`, `Dashboard layout` | 外观先问负责人 |
| 订单列表, 新建和编辑订单, 订单抽屉 | 页面 `Order list page`, `Order form`, `Compact new-order form`, `Order detail drawer` | 明细不改订单金额 |
| 订单阶段, 收款, 定金 | 页面 `stage and payment rules` | 业务规则, 先问负责人 |
| 粘贴识别, AI 识别 | 页面 `paste recognition`, `AI recognition`; 后台 `mac-app/ai-chat.js` | 样例在 `scripts/fixtures/customer-recognition-cases.json` |
| 客户, 客户档案, 合并, 来源 | 页面 `Customers page`, `Customer duplicates`, `Customer sources`; 后台 `mac-app/customer-ids.js` | 客户编号不能丢 |
| 物流, 运单号查询 | 页面 `Logistics page`; 后台 `mac-app/carrier-tracking.js` | |
| 今日待办 (按订单算的提醒), 日历 | 页面 `Tasks and reminders`, `Tasks page`, `Calendar` | 和我的任务是两回事 |
| 我的任务, 每日简报 | 页面 `My tasks`, `Daily brief`; 后台 `mac-app/my-task-store.js`, `mac-app/daily-brief.js` | 和今日待办是两回事 |
| 续费 (代码里叫 subscriptions) | 页面 `Renewals`; 后台 `mac-app/subscription-store.js` | 不进订单数据 |
| 平台费用, 公司成本, 利润 | 页面 `Costs`, `Profit`; 后台 `mac-app/cost-store.js` | 改利润算法要连 `scripts/test-profit-rules.js` 一起改 |
| 汇率, 金额换算, 业绩目标 | 页面 `Amounts in USD and RMB`; 后台 `mac-app/usd-cny-rate.js`, `mac-app/try-cny-rate.js`, `mac-app/ecb-rates.js` | |
| 出 PI, 导出和导入 | 页面 `Proforma invoice`, `Export, import`; 外壳 `mac-app/native/Sources/TradeOrderSystemNative/PdfExport.swift` | PI 只写客户能看的 |
| 保存, 冲突, 数据库 | 页面 `Save engine`, `Saving to the local database`; 后台 `mac-app/server.js`, `server-rs/src/state.rs` | 动到真实数据, 先看 `CLAUDE.md` 的 Rules that are easy to break |
| 备份, 恢复, 占用空间 | 页面 `Backups and data tools`; 后台 `mac-app/backup-names.js`, `mac-app/backup-attachments.js`, `mac-app/storage-usage.js` | |
| 登录, 订单同步 | 页面 `Company login`, `Order sync`; 后台 `mac-app/company-login.js`, `mac-app/laicai-sync.js` | 测试不连真实服务 |
| 飞书通知 | 页面 `Feishu order notifications`; 后台 `mac-app/feishu-notify.js`, `mac-app/feishu-settings.js` | 测试不发真实消息 |
| WhatsApp 同步 | `chrome-extension/whatsapp-sync/`; 后台 `mac-app/whatsapp-store.js`, `mac-app/whatsapp-native-host.js` | |
| 更新软件, 菜单栏, 快捷键, 系统通知 | 外壳 `mac-app/native/`; 页面 `App update status`, `Menu bar and quick task` | 外壳按名字叫页面的函数, 不能改名 |
| 弹窗, 提示条, 动效, 配色 | 页面 `UI layer`, `Motion`, `Theme` | 外观先问负责人 |
| 测试和检查脚本, CI | `scripts/`, `scripts/helpers/`, `.github/workflows/` | 写测试的规矩在 `CLAUDE.md` 的 Rules that are easy to break |

## 说明文件

| 文件 | 什么时候读 | 里面有 |
| --- | --- | --- |
| `docs/requirements/README.md` | 每次开工都读. 负责人说了以后都要遵守的, 也记进这个文件夹 | 每次都要守的 15 条, 做哪类事读哪篇: 设计, 用词, 业务, 钱, 数据, 安全, 流程, 汇报, 不做的 |
| `CLAUDE.md` | 开工自动读到 | 替负责人做完的总规则, 推送前检查, 容易弄坏的规则, 审查, 发版, 哪些先问 |
| `docs/glossary.md` | 改界面上的字, 或要用一个新词时 | 每个词的统一叫法, 不再用的叫法, 日期写法 |
| `README.md` | 第一次装环境, 查安装和更新怎么工作, 查密钥放哪时 | 安装, 打包, 更新流程, 隔离数据, 外部服务 |
| `server-rs/PORTING.md` | 改后台, 或继续把后台换成 Rust 时. 很长, 先搜 `^## ` 看目录, 不是做这件事就不要读 | 步骤, 两种语言哪里不一样, 接口, 数据表, 函数清单 |
| `docs/feishu-local-configuration.md` | 飞书通知发不出去, 或改飞书设置时 | 设置文件, 找命令行工具的顺序, 简报, 更新限制 |
| `chrome-extension/whatsapp-sync/README.md` | 装插件, 或改 WhatsApp 同步时 | 安装, 用法, 范围和限制, 数据和权限 |
| `mac-app/README.md` | 打包或换掉装好的软件之前 | 打包做什么, 什么不能手动换 |
| `docs/ui-prototype/README.md` | 要看最早的界面原型时, 平时不用 | 原型里有什么, 哪些已经去掉 |

## 不要动

- `chrome-extension/whatsapp-sync/vendor/`: 别人的代码, 检查会核对它一字不差. 第三方授权写在 `THIRD_PARTY_NOTICES.md`.
- `VERSION` 和 `release-notes/` 里带版本号的文件: 发版流程自动写, 查某一版改了什么时才看. 新说明只放 `release-notes/next/`.
- `trade-order-data.json`: 示例数据, 不是真实订单. `.claude/`: 插件设置. `scripts/fixtures/old-databases/`: 脚本生成的旧版数据库.

## 踩过的坑

`CLAUDE.md` 的 Rules that are easy to break; 后台的看 `server-rs/PORTING.md` 的 What bites. 还没定的事: `docs/requirements/to-confirm.md`.
