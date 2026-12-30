// 外壳（Swift）的线程检查，npm run check 里跑。外壳的类都属于主线程；macOS 从别的线程叫到它们，Swift 会当场结束软件，
// 编译时却不提醒：V3.248 到 V3.252 就是这样一过零点就闪退的。所以只许用下面这种写法：
//   - 不收系统通知、不设定时器（时间归页面管，它每分钟看一次）。真要加一个：处理函数写 nonisolated，里面只有一句
//     DispatchQueue.main.async { … }，再把那一行的原文写进 checkedLines；
//   - 交给系统、可能在别的线程上被叫的闭包写 @Sendable：碰了主线程的东西，编译就不过；
//   - 不写「我敢说现在就在主线程」（assumeIsolated 这一类）：说错了就是闪退。
const fs = require('node:fs');
const path = require('node:path');

// 看过、确定安全的例外：那一行去掉两头空格的原文。
const checkedLines = new Set([]);

const listeners = /\baddObserver\s*\(|\.publisher\s*\(\s*for\b|\.notifications\s*\(\s*named\b|\bCFNotificationCenter|\.observe\s*\(\s*\\|\bTimer\s*[.(]|\bDispatchSource\b|\bNSBackgroundActivityScheduler\b|\b(?:CV|CA)DisplayLink|\.displayLink\s*\(|\badd(?:Global|Local)MonitorForEvents\b|\bperform\s*\(\s*#selector|\bperformSelector\b|\bdetachNewThread|\bThread\s*[({]/;
const claims = /\bassumeIsolated\b|\bpreconditionIsolated\b|\bassertIsolated\b|\bdispatchPrecondition\b|\bunsafeBitCast\b/;
// 会在别的线程上回来的系统接口后面跟着的闭包，和任何写成 …Handler = { }、…Handler: { } 的闭包。
const callbacks = /(?:\w*[hH]andler\s*[:=]|\bNSImage\s*\(\s*size\s*:[^{}]*\)|\bget(?:NotificationSettings|PendingNotificationRequests|DeliveredNotifications|NotificationCategories)(?:\s*\(\s*\))?|\brequestAuthorization\s*\([^{}]*\)|\b(?:data|download|upload)Task\s*\([^{}]*\)|\bDispatchQueue\.global\s*\([^{}]*\)\.async(?:After)?(?:\s*\([^{}]*\))?)\s*\{(?!\s*@Sendable\b)/g;
// 菜单和按钮的动作由 AppKit 在主线程上叫；别的地方要 #selector，就是把方法交给了说不准在哪个线程上叫它的人。
const actions = /\baction\s*:\s*#selector|\baddCommand\s*\(.*#selector|\bcase\s+#selector/;
// 这些协议的方法在后台线程上来，实现它们的类不能属于主线程。写在 extension 里看不出类属于谁，所以只许写在类上。
const background = /\b(?:URLSession\w*Delegate|UNUserNotificationCenterDelegate)\b/;
const mainThread = /\bNS(?:Application|Window|Menu|TextField)Delegate\b|\bWK\w+(?:Delegate|Handler)\b|\bNS(?:View|Window|Panel|ViewController|WindowController)\b/;

// source 里每一处不行的写法：{ line, text, why }。
function findThreadProblems(source) {
  // 注释换成等长的空格，行号不变；字符串里的 // 和 /* 不是注释。
  const code = source.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, text => text[0] === '"' ? text : text.replace(/[^\n]/g, ' '));
  const lines = code.split('\n');
  const original = source.split('\n');
  const problems = new Map();
  const add = (index, why) => {
    if (!checkedLines.has(original[index].trim()) && !problems.has(index)) problems.set(index, { line:index + 1, text:original[index].trim(), why });
  };
  lines.forEach((line, index) => {
    if (listeners.test(line)) add(index, '外壳不收系统通知、不设定时器，时间归页面管');
    if (claims.test(line)) add(index, '不要断言自己在主线程，用 DispatchQueue.main.async 交过去');
    if (/#selector\s*\(/.test(line) && !actions.test(line)) add(index, '#selector 只给菜单和按钮的 action 用');
  });
  const lineAt = index => code.slice(0, index).split('\n').length - 1;
  for (const match of code.matchAll(/(@MainActor\s+)?(?:\b(?:public|private|fileprivate|final)\s+)*\b(class|actor|struct|extension)\s+[\w.]+\s*:([^{]*)\{/g)) {
    if (background.test(match[3]) && (match[1] || match[2] === 'extension' || mainThread.test(match[3]))) {
      add(lineAt(match.index + match[0].search(background)), '这个协议的方法在后台线程上来，写在一个不属于主线程的类上，不要写在 extension 里');
    }
  }
  for (const match of code.matchAll(callbacks)) {
    add(lineAt(match.index + match[0].length), '系统可能在别的线程上叫这个闭包，写成 { @Sendable … }');
  }
  return [...problems.values()].sort((a, b) => a.line - b.line);
}

function checkNativeThreads(root) {
  const folder = path.join('mac-app', 'native', 'Sources', 'TradeOrderSystemNative');
  return fs.readdirSync(path.join(root, folder)).filter(name => name.endsWith('.swift')).sort().flatMap(name =>
    findThreadProblems(fs.readFileSync(path.join(root, folder, name), 'utf8')).map(({ line, text, why }) => `${folder}/${name}:${line}  ${why}\n    ${text}`));
}

module.exports = { findThreadProblems, checkNativeThreads };
