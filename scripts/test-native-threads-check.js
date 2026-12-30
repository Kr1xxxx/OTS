#!/usr/bin/env node
// 外壳线程检查（npm run check 里的那一段）自己的测试：会让软件闪退的写法要被拦下，安全的写法放过。
const assert = require('node:assert/strict');
const path = require('node:path');
const { findThreadProblems, checkNativeThreads } = require('./helpers/native-threads-check');

const lines = source => findThreadProblems(source).map(problem => problem.line);
const bad = [
  // V3.248 到 V3.252 过零点闪退的那一行，和看上去修好了、其实还在管时间的写法。
  'NotificationCenter.default.addObserver(self, selector: #selector(refreshMacBar), name: .NSCalendarDayChanged, object: nil)',
  'NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: nil) { _ in self.refresh() }',
  'NotificationCenter.default.publisher(for: .NSCalendarDayChanged).sink { _ in }',
  'for await _ in NotificationCenter.default.notifications(named: .NSCalendarDayChanged) {}',
  'Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { _ in }',
  'let timer = DispatchSource.makeTimerSource()',
  'token = window.observe(\\.frame) { _, _ in }',
  'MainActor.assumeIsolated { fire() }',
  'dispatchPrecondition(condition: .onQueue(.main))',
  'center.register(self, #selector(changed))',
  'process.terminationHandler = { [weak self] _ in }',
  'handle.readabilityHandler = { readable in }',
  'NSImage(size: NSSize(width: 16, height: 16), flipped: false) { rect in true }',
  'center.getNotificationSettings { settings in }',
  'center.requestAuthorization(options: [.alert]) { granted, _ in }',
  'session.dataTask(with: request) { data, response, error in }.resume()',
  'DispatchQueue.global(qos: .utility).async { work() }',
  'final class Downloads: NSWindowController, URLSessionDownloadDelegate {',
  '@MainActor final class Alerts: NSObject, UNUserNotificationCenterDelegate {',
  'extension AppDelegate: UNUserNotificationCenterDelegate {',
  'extension AppDelegate: @preconcurrency UNUserNotificationCenterDelegate {',
  // 闭包写在括号里面，和不认识名字的接口。
  'NSImage(size: s, flipped: false, drawingHandler: { rect in true })',
  'center.requestAuthorization(options: [.alert], completionHandler: { granted, _ in })',
  'session.dataTask(with: request, completionHandler: { data, response, error in }).resume()',
  'center.getNotificationSettings(completionHandler: { settings in })',
  'monitor.pathUpdateHandler = { path in }',
  'let pattern = "/*"; process.terminationHandler = { _ in }; let end = "*/"'
];
for (const source of bad) assert.deepEqual(lines(source), [1], `要拦下：${source}`);
assert.deepEqual(lines('@MainActor\nfinal class Alerts: NSObject, UNUserNotificationCenterDelegate {'), [2]);
assert.deepEqual(lines('final class Shell: NSObject, NSApplicationDelegate,\n  URLSessionDataDelegate {'), [2], '协议写成两行');
assert.deepEqual(lines('/* 一\n二 */\nlet a = 1\nprocess.terminationHandler =\n  { _ in }'), [5], '行号不受注释影响，换行写也拦');

const good = [
  'let item = NSMenuItem(title: "设置…", action: #selector(openSettings(_:)), keyEquivalent: ",")',
  'addCommand("打开 OTS", #selector(openWindow))',
  'case #selector(NSResponder.insertNewline(_:)):',
  'process.terminationHandler = { @Sendable [weak self] _ in }',
  'readable.readabilityHandler = nil',
  'NSImage(size: NSSize(width: 16, height: 16), flipped: false) { @Sendable rect in true }',
  'center.getNotificationSettings { @Sendable settings in }',
  'DispatchQueue.main.async { [weak self] in self?.refresh() }',
  'while process.isRunning { Thread.sleep(forTimeInterval: 0.05) }',
  'final class TaskNotifications: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {',
  '// NotificationCenter.default.addObserver(self, selector: #selector(old), name: x, object: nil)',
  'session.dataTask(with: request, completionHandler: { @Sendable data, response, error in })',
  'webView.evaluateJavaScript("go()", completionHandler: nil)',
  'let page = "http://127.0.0.1"; new.observe(region)'
];
for (const source of good) assert.deepEqual(lines(source), [], `不该拦：${source}`);

assert.deepEqual(checkNativeThreads(path.resolve(__dirname, '..')), [], '现在的外壳里没有这种写法');
console.log('native threads check tests passed');
