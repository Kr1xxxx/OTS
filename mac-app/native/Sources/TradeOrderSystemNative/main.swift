import Cocoa
import Darwin
import Foundation
import TradeOrderSystemCore
import WebKit

final class DragRegionView: NSView {
    private var dragRects: [NSRect] = []
    private var exclusionRects: [NSRect] = []

    override var mouseDownCanMoveWindow: Bool { true }

    func update(dragRects: [NSRect], exclusionRects: [NSRect]) {
        self.dragRects = dragRects
        self.exclusionRects = exclusionRects
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard dragRects.contains(where: { $0.contains(point) }),
              !exclusionRects.contains(where: { $0.contains(point) }) else { return nil }
        return self
    }

    override func mouseDown(with event: NSEvent) {
        // 连按两下：按「系统设置 › 桌面与程序坞 › 连按窗口标题栏以…」缩放或最小化，和普通标题栏一样。
        if event.clickCount == 2 {
            switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
            case "Minimize": window?.miniaturize(nil)
            case "None": break
            default: window?.zoom(nil)
            }
            return
        }
        window?.performDrag(with: event)
    }
}

private let serverPortDefaultsKey = "LocalServerPort"

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, @unchecked Sendable {
    private var window: NSWindow?
    private var webView: WKWebView?
    private var dragRegionView: DragRegionView?
    private var auxiliaryWindows: [NSWindow] = []

    private let startupQueue = DispatchQueue(label: "com.local.tradeordersystem.server-startup", qos: .userInitiated)
    private let processLock = NSLock()
    nonisolated(unsafe) private var serverProcess: Process?
    nonisolated(unsafe) private var serverOutput = ""
    nonisolated(unsafe) private var stopping = false
    /// Recent automatic restarts of the local server; more than 3 in 5 minutes stops retrying.
    nonisolated(unsafe) private var serverRestarts: [Date] = []

    /// What serves the page: the Rust backend, or the bundled Node with server.js (see BackendSwitch).
    private struct Backend: Sendable {
        let program: String
        let isRust: Bool
    }
    /// The two programs of this app and what they are started with. `rust` is nil in an app without it.
    private struct Backends: Sendable {
        let rust: Backend?
        let node: Backend
        let server: URL
        let resources: URL
        let version: String
    }
    /// Why the Rust backend does not run. `output` is what it wrote last. `final`: not tried again in this version.
    /// `said`: worth a word on the page, which it is not when the Rust backend never got to run.
    private struct Fault: Sendable {
        let reason: String
        var output = ""
        var final = true
        var said = true
    }
    /// The Rust backend failed and Node took over; said once, as soon as the page is there.
    private var backendFellBack = false
    /// Set while the page that is open was loaded from the Rust backend.
    private var pageFromRust: Backends?
    /// The page could not read the orders through the Rust backend. Kept once Node has shown that it can.
    private var unreadable: (backends: Backends, fault: Fault)?

    private var localIdentity: LocalServiceIdentity?
    private var originPolicy: LocalOriginPolicy?
    private var appHasLoaded = false

    private var allowTermination = false
    private var terminationInProgress = false
    private var terminationReplyPending = false
    private var flushAttemptID: UUID?
    private var dialogProbeID: UUID?
    private var checkedForUpdatesAtLaunch = false
    /// The web content process crashed and the page was reloaded; say so once it is back.
    private var reloadedAfterCrash = false
    private var taskNotifications: TaskNotifications?
    /// The page has reported in (appBooted) and can open a task; a notification clicked before that waits here.
    private var pageBooted = false
    private var notificationToOpen: (kind: TaskReminder.Kind, id: String)?
    /// The menu bar icon and the global hot key, as the page last asked for them ("macBar" message).
    private var macBar = MenuBarContent()
    private var hotKeyRefused = false
    /// Questions to the page that are still open, see `askPage`.
    private var pageQuestions: [UUID: @MainActor (PageAnswer) -> Void] = [:]
    /// The window was closed in full screen: it goes away once it has left its own space.
    private var hideAfterFullScreen = false
    private lazy var quickTask = QuickTaskPanel(
        read: { [unowned self] text, answer in self.askPage("otsReadQuickTask", [text], answer) },
        save: { [unowned self] text, answer in self.askPage("otsSaveQuickTask", [text], answer) }
    )
    private lazy var globalHotKey = GlobalHotKey { [unowned self] in self.quickTask.toggle() }
    private lazy var menuBarItem = MenuBarItem(actions: MenuBarItem.Actions(
        refresh: { [unowned self] in self.refreshMacBar() },
        finish: { [unowned self] id, done, answer in self.askPage("otsFinishTask", [id, done], answer) },
        openTask: { [unowned self] id in self.openInPage("otsOpenTaskReminder", id) },
        openOrder: { [unowned self] id in self.openInPage("otsOpenDueOrder", id) },
        newTask: { [unowned self] in self.quickTask.toggle() },
        openWindow: { [unowned self] in self.showMainWindow() }
    ))
    /// Exit code of server.js when another running copy holds the same data folder.
    nonisolated private static let serverLockedExitCode: Int32 = 75
    /// Automatic update checks tick this often; AppUpdater itself skips a tick within 6 hours of a good check.
    private static let updateCheckTick: TimeInterval = 30 * 60

    /// 界面缩放（像浏览器 ⌘-/⌘+）：原型是 1440×920 窗口缩到浏览器里看的，软件原来默认 85% 和原型一样紧凑；
    /// 用户嫌字小，默认改成 90%（整体大约 6%，比例不变）。
    private static let uiZoomKey = "uiZoom"
    private static let uiZoomDefault = 0.9
    /// 85% 还是默认的时候，按过 ⌘0 或在设置里点过 85% 的人存的是 0.85；默认改成 90% 后把这个旧默认清掉一次，
    /// 让他们也用上新默认。之后再自己选 85% 就照存，不会再被改。
    private static let uiZoomDefaultVersionKey = "uiZoomDefaultVersion"
    private static func migrateUiZoomDefault() {
        let defaults = UserDefaults.standard
        guard defaults.integer(forKey: uiZoomDefaultVersionKey) < 2 else { return }
        if let stored = defaults.object(forKey: uiZoomKey) as? Double, abs(stored - 0.85) < 0.001 {
            defaults.removeObject(forKey: uiZoomKey)
        }
        defaults.set(2, forKey: uiZoomDefaultVersionKey)
    }
    private static let uiZoomRange = 0.7...1.2
    private var uiZoom: Double {
        let stored = UserDefaults.standard.object(forKey: Self.uiZoomKey) as? Double ?? Self.uiZoomDefault
        return Self.clampZoom(stored)
    }

    private static func clampZoom(_ value: Double) -> Double {
        guard value.isFinite else { return uiZoomDefault }
        let stepped = (value * 20).rounded() / 20
        return min(max(stepped, uiZoomRange.lowerBound), uiZoomRange.upperBound)
    }

    private lazy var updater = AppUpdater(
        prepareToQuit: { [unowned self] completion in self.prepareForUpdateRelaunch(completion) },
        quit: { [unowned self] in
            self.allowTermination = true
            // The 准备更新 sheet comes off first: with it still attached, terminate did not quit the app
            // (V3.203 and V3.204), and the installer gave up after waiting 60 s for this process to exit.
            // Data is saved and backed up by now, and nothing else runs on the main thread before exit.
            self.endUpdatePreparationSheet()
            // ⌘Q pressed while the update was saving: answer that request instead of starting another.
            if self.terminationReplyPending {
                self.terminationReplyPending = false
                NSApp.reply(toApplicationShouldTerminate: true)
            } else {
                NSApp.terminate(nil)
            }
        },
        quitAbandoned: { [unowned self] in
            // The installer stopped waiting while this process still runs: it is an ordinary running app again.
            self.allowTermination = false
            self.endUpdatePreparationSheet()
            self.window?.makeKeyAndOrderFront(nil)
        },
        report: { [unowned self] status in self.showUpdateStatus(status) },
        confirmInstall: { [unowned self] version, notes in await self.confirmUpdate(version: version, notes: notes) },
        unsavedFormsBlocker: { [unowned self] in await self.unsavedFormsBlocker() }
    )

    /// Hands updater progress to the page, which draws it on the 更新 button.
    private func showUpdateStatus(_ status: UpdateStatus) {
        guard appHasLoaded, let webView,
              let data = try? JSONSerialization.data(withJSONObject: status.payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.otsAppUpdateStatus && window.otsAppUpdateStatus(\(json))", completionHandler: nil)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Self.migrateUiZoomDefault()
        // 单实例：已经有一份在运行（比如在 DMG 里又打开了一份），把那一份叫到前面，自己退出。
        // 两份同时开会各起一个服务、写同一个数据库，保存永远冲突，还会轮流改写端口。
        if let identifier = Bundle.main.bundleIdentifier {
            let me = ProcessInfo.processInfo.processIdentifier
            if let other = NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
                .first(where: { $0.processIdentifier != me && !$0.isTerminated }) {
                other.activate(options: [])
                allowTermination = true
                NSApp.terminate(nil)
                return
            }
        }
        taskNotifications = TaskNotifications { [weak self] kind, id in self?.openNotification(kind, id) }
        createMainMenu()
        createWindow()
        updater.cleanupInterruptedDownload()
        startLocalServer()
        // The number beside the icon is about today; the page's own clock runs slowly while its window is hidden.
        NotificationCenter.default.addObserver(self, selector: #selector(dayMayHaveChanged), name: .NSCalendarDayChanged, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(dayMayHaveChanged), name: NSWorkspace.didWakeNotification, object: nil)
        scheduleAutomaticUpdateCheck()
    }

    /// Long-running sessions still hear about new versions (the app often stays open for a week).
    private func scheduleAutomaticUpdateCheck() {
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.updateCheckTick) { [weak self] in
            guard let self else { return }
            if self.appHasLoaded { self.updater.checkForUpdates(userInitiated: false) }
            self.scheduleAutomaticUpdateCheck()
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        guard appHasLoaded, checkedForUpdatesAtLaunch else { return }
        updater.checkForUpdates(userInitiated: false)
    }

    /// A click on the Dock icon, or opening the app again, brings a closed window back.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if let window, !window.isVisible, !window.isMiniaturized { showMainWindow() }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if allowTermination { return .terminateNow }
        if terminationInProgress {
            // A quit or an update is already saving: remember this request and answer it when that
            // finishes (it used to stay unanswered, leaving the app stuck "quitting").
            terminationReplyPending = true
            if updatePreparing { showPageToast("正在准备更新，请稍候…") }
            return .terminateLater
        }
        beginTermination(replyToApplication: true)
        return .terminateLater
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if allowTermination { return true }
        guard sender === window else { return true }
        if updatePreparing {
            showPageToast("正在准备更新，请稍候…")
        } else if !terminationInProgress {
            // Without a working page there is nothing the icon and the hot key could do: quit as before.
            if macBar.keepRunning, pageBooted { hideMainWindow() } else { beginTermination(replyToApplication: false) }
        }
        return false
    }

    func windowDidEnterFullScreen(_ notification: Notification) { setFullScreenClass(true) }
    func windowDidExitFullScreen(_ notification: Notification) {
        setFullScreenClass(false)
        if hideAfterFullScreen {
            hideAfterFullScreen = false
            window?.orderOut(nil)
        }
    }

    /// The page keeps running with everything in it, a half-filled form too; only what it has not saved yet is sent now.
    private func hideMainWindow() {
        guard let window else { return }
        webView?.evaluateJavaScript("window.flushPendingSave && void window.flushPendingSave()", completionHandler: nil)
        if window.styleMask.contains(.fullScreen) {
            hideAfterFullScreen = true
            window.toggleFullScreen(nil)
        } else {
            window.orderOut(nil)
        }
    }

    private func showMainWindow() {
        hideAfterFullScreen = false
        NSApp.activate(ignoringOtherApps: true)
        guard let window else { return }
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
    }

    /// 全屏时没有红黄绿按钮，侧栏顶部不用再让出标题栏高度。
    private func setFullScreenClass(_ on: Bool) {
        webView?.evaluateJavaScript("document.documentElement.classList.toggle('mac-fullscreen', \(on))", completionHandler: nil)
    }

    private func showPageToast(_ text: String) {
        guard appHasLoaded, let webView,
              let data = try? JSONSerialization.data(withJSONObject: [text]),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.uiToast && window.uiToast(\(json)[0])", completionHandler: nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        flushAttemptID = nil
        processLock.lock()
        stopping = true
        let process = serverProcess
        processLock.unlock()
        if let process {
            terminate(process, timeout: 2.0)
        }
    }

    private func createWindow() {
        let config = WKWebViewConfiguration()
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        // Tab reaches buttons and links, not only text fields. WebKit on macOS leaves them out unless the user
        // turned on "Keyboard navigation" in System Settings, and then Tab in a dialog jumped from its last text
        // field to the page behind it: the page's focus traps stand on the dialog's first and last control.
        config.preferences.tabFocusesLinks = true
        // A closed window keeps its page working: the menu bar icon and the quick task box ask it.
        if #available(macOS 14.0, *) { config.preferences.inactiveSchedulingPolicy = .none }
        config.userContentController.add(self, name: "windowDragRegions")
        config.userContentController.add(self, name: "appUpdate")
        config.userContentController.add(self, name: "appBooted")
        config.userContentController.add(self, name: "uiZoom")
        config.userContentController.add(self, name: "appTheme")
        config.userContentController.add(self, name: "taskReminders")
        config.userContentController.add(self, name: "dailyBriefs")
        config.userContentController.add(self, name: "savePdf")
        config.userContentController.add(self, name: "macBar")
        installUserScripts(config.userContentController)

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        webView.pageZoom = CGFloat(uiZoom)
        self.webView = webView

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1440, height: 920),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "外贸订单跟进系统"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.backgroundColor = .clear
        window.isMovableByWindowBackground = true
        // 最窄 1200：默认 90% 缩放下页面至少 1333 px 宽。1300 px 时客户列表「3 单 · 单号」那一栏正好卡在边上，
        // 字体稍宽一点（Linux CI 上这串字 123.7 px）就被截，1333 px 时这格 126 px；
        // 工作台卡片的日期、客户列表的单号和日期不会被截掉（scripts/test-min-window-ui.js 按这里的数核对）。
        // 至少要大于 1100：页面里工作台网格、「布局」按钮等的分界是 min-width:1101px，界面大小 100% 时窗口
        // 正好 1100 px 宽，存好的布局就不生效、「布局」按钮也没了。
        window.minSize = NSSize(width: 1200, height: 720)
        window.center()
        window.delegate = self

        let container = NSView(frame: NSRect(x: 0, y: 0, width: 1440, height: 920))
        container.autoresizingMask = [.width, .height]
        webView.frame = container.bounds
        webView.autoresizingMask = [.width, .height]
        container.addSubview(webView)

        let dragRegionView = DragRegionView(frame: container.bounds)
        dragRegionView.autoresizingMask = [.width, .height]
        container.addSubview(dragRegionView)
        self.dragRegionView = dragRegionView

        window.contentView = container
        window.makeKeyAndOrderFront(nil)
        self.window = window
    }

    /// Zoom first (document start), then the drag-region bridge. Re-run whenever the zoom changes:
    /// the zoom script text is fixed when added, so a reload used to get the zoom from launch time.
    private func installUserScripts(_ controller: WKUserContentController) {
        controller.removeAllUserScripts()
        controller.addUserScript(WKUserScript(
            source: "window.__otsUiZoom = \(uiZoom);",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        controller.addUserScript(WKUserScript(
            source: Self.dragBridgeSource,
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        ))
    }

    private static let dragBridgeSource = """
    (() => {
      if (window.__tradeOrderWindowDragRegionsInstalled) return;
      window.__tradeOrderWindowDragRegionsInstalled = true;
      const handler = window.webkit?.messageHandlers?.windowDragRegions;
      if (!handler) return;
      const toRect = element => {
        const rect = element.getBoundingClientRect();
        return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
      };
      let scheduled = false;
      const report = () => {
        scheduled = false;
        const region = document.querySelector('.topbar-left-drag-region');
        if (!region) return;
        const topbar = region.closest('.topbar');
        // 弹窗、抽屉、通知面板打开时不留拖动区，免得盖住它们顶部的按钮。
        if (document.querySelector('.modal-backdrop.open, .notif-panel:not([hidden])')) {
          handler.postMessage({ region: toRect(region), regions: [], exclusions: [] });
          return;
        }
        // 整条顶栏（含上下留白）和侧栏顶部的空白都能拖动窗口；按钮、输入框、搜索框除外。
        const regionRect = topbar ? toRect(topbar) : toRect(region);
        const regions = [regionRect];
        // 侧栏顶上给红黄绿让出的那一条，一直到第一个导航按钮上沿，和普通标题栏一样能拖。
        const firstNavItem = document.querySelector('.sidebar .nav-item');
        if (firstNavItem) {
          const sidebarRect = firstNavItem.closest('.sidebar').getBoundingClientRect();
          const height = firstNavItem.getBoundingClientRect().top - sidebarRect.top;
          if (height > 1) regions.push({ x: sidebarRect.left, y: sidebarRect.top, width: sidebarRect.width, height });
        }
        const exclusions = [...(topbar || region).querySelectorAll('input, button, select, textarea, a, [contenteditable="true"], .search, .global-search-panel, .top-actions')]
          .map(toRect);
        // 打开的下拉、右键菜单伸进顶栏时，那一块是点菜单，不是拖窗口。
        document.querySelectorAll('.app-select-popover:not([hidden]), [role="menu"]:not([hidden]), [role="listbox"]:not([hidden])')
          .forEach(element => exclusions.push(toRect(element)));
        handler.postMessage({ region: regionRect, regions, exclusions });
      };
      const scheduleReport = () => {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(report);
      };
      const start = () => {
        const region = document.querySelector('.topbar-left-drag-region');
        if (!region) return;
        new ResizeObserver(scheduleReport).observe(region);
        new MutationObserver(scheduleReport).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
        window.addEventListener('resize', scheduleReport, { passive: true });
        scheduleReport();
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
      else start();
    })();
    """

    /// Only the main window's top frame, on the local app origin, may drive the native side
    /// (an attachment window shares the configuration and its handlers).
    private func isFromAppPage(_ message: WKScriptMessage) -> Bool {
        guard let webView, message.webView === webView, message.frameInfo.isMainFrame,
              let url = webView.url else { return false }
        return originPolicy?.contains(url) == true
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard isFromAppPage(message) else { return }
        if message.name == "appTheme" {
            // 原生弹窗、菜单、附件窗口跟页面用同一套深浅色；跟随系统时交还给系统。
            switch (message.body as? [String: Any])?["theme"] as? String {
            case "dark": NSApp.appearance = NSAppearance(named: .darkAqua)
            case "light": NSApp.appearance = NSAppearance(named: .aqua)
            default: NSApp.appearance = nil
            }
            return
        }
        if message.name == "uiZoom" {
            guard let url = webView?.url, originPolicy?.contains(url) == true else { return }
            let body = message.body as? [String: Any]
            if let zoom = (body?["zoom"] as? NSNumber)?.doubleValue ?? (message.body as? NSNumber)?.doubleValue {
                setUiZoom(zoom)
            }
            return
        }
        if message.name == "appUpdate" {
            guard let url = webView?.url, originPolicy?.contains(url) == true else { return }
            updater.checkForUpdates(userInitiated: true)
            return
        }
        if message.name == "taskReminders" {
            guard let body = message.body as? [String: Any] else { return }
            if body["due"] as? Bool == true {
                taskNotifications?.dueWithoutPermission()
            } else {
                taskNotifications?.update(.task, TaskReminder.list(from: body["reminders"]))
            }
            return
        }
        if message.name == "dailyBriefs" {
            guard let body = message.body as? [String: Any] else { return }
            taskNotifications?.update(.brief, TaskReminder.list(from: body["briefs"], kind: .brief))
            return
        }
        if message.name == "savePdf" {
            savePdf(message.body as? [String: Any] ?? [:])
            return
        }
        if message.name == "macBar" {
            updateMacBar(MenuBarContent(message: message.body))
            return
        }
        if message.name == "appBooted" {
            guard let body = message.body as? [String: Any], body["booted"] as? Bool == true else { return }
            pageBooted = true
            sayBackendFellBack()
            if let target = notificationToOpen { openNotification(target.kind, target.id) }
            guard body["databaseReady"] as? Bool == true else {
                FileHandle.standardError.write(Data("OTS: read-only recovery page is ready\n".utf8))
                leaveRustBackend()
                return
            }
            updater.pageDidBoot()
            if let (backends, fault) = unreadable {
                unreadable = nil
                noteFallback(backends, fault)
            }
            return
        }
        guard message.name == "windowDragRegions",
              let url = webView?.url,
              originPolicy?.contains(url) == true,
              let body = message.body as? [String: Any],
              let region = body["region"] as? [String: Any],
              let dragRegionView else { return }
        let regions = body["regions"] as? [[String: Any]] ?? [region]
        let dragRects = nativeRects(from: regions, in: dragRegionView)
        let exclusions = nativeRects(from: body["exclusions"] as? [[String: Any]] ?? [], in: dragRegionView)
        dragRegionView.update(dragRects: dragRects, exclusionRects: exclusions)
    }

    /// The page hands over a finished document (「出 PI」) and hears back once it is saved, cancelled or failed.
    private func savePdf(_ body: [String: Any]) {
        guard let window else { return }
        let html = body["html"] as? String ?? ""
        let pages = (body["pages"] as? NSNumber)?.intValue ?? 0
        let name = body["name"] as? String ?? "PI.pdf"
        Task { @MainActor [weak self] in
            var result: [String: Any] = [:]
            do {
                if let saved = try await PdfExport.save(html: html, pages: pages, name: name, over: window) {
                    result = ["saved": true, "name": saved]
                }
            } catch {
                result = ["error": error.localizedDescription]
            }
            guard let data = try? JSONSerialization.data(withJSONObject: result),
                  let json = String(data: data, encoding: .utf8) else { return }
            self?.webView?.evaluateJavaScript("window.otsPdfDone && window.otsPdfDone(\(json))", completionHandler: nil)
        }
    }

    /// A notification was clicked: bring the window to the front and open that task, or the dashboard for the brief. The
    /// click may have started the app, or the page may be reloading; then it waits until the page reports in.
    private func openNotification(_ kind: TaskReminder.Kind, _ id: String) {
        guard pageBooted else {
            showMainWindow()
            notificationToOpen = (kind, id)
            return
        }
        notificationToOpen = nil
        openInPage(kind == .task ? "otsOpenTaskReminder" : "otsOpenDailyBrief", id)
    }

    /// Brings the window to the front and lets the page open something in it.
    private func openInPage(_ function: String, _ id: String) {
        showMainWindow()
        guard pageBooted, let webView,
              let data = try? JSONSerialization.data(withJSONObject: [id]),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.\(function) && window.\(function)(\(json)[0])", completionHandler: nil)
    }

    private func updateMacBar(_ content: MenuBarContent) {
        macBar = content
        menuBarItem.update(content)
        let refused = !globalHotKey.set(content.hotKey)
        guard refused || hotKeyRefused else { return }
        hotKeyRefused = refused
        webView?.evaluateJavaScript("window.otsHotKeyRefused && window.otsHotKeyRefused(\(refused))", completionHandler: nil)
    }

    /// macOS posts "the day changed" on a thread of its own, and a method of the main thread that is called from another
    /// one ends the app (V3.248 to V3.252 crashed at midnight). So this one runs anywhere and only passes it on.
    @objc nonisolated private func dayMayHaveChanged() {
        DispatchQueue.main.async { [weak self] in self?.refreshMacBar() }
    }

    private func refreshMacBar() {
        guard pageBooted else { return }
        webView?.evaluateJavaScript("window.otsRefreshMacBar && window.otsRefreshMacBar()", completionHandler: nil)
    }

    /// Asks the page for something the menu or the quick task box shows. It always gets an answer: a page that is not
    /// there yet or does not reply within 10 s is an answer too.
    private func askPage(_ function: String, _ arguments: [Any], _ completion: @escaping @MainActor (PageAnswer) -> Void) {
        guard pageBooted, let webView else {
            completion(PageAnswer(nil, missing: "OTS 还没打开好，等几秒再试"))
            return
        }
        let id = UUID()
        pageQuestions[id] = completion
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            self?.pageQuestions.removeValue(forKey: id)?(PageAnswer(nil, missing: "OTS 没有回应，打开看一下有没有存进去"))
        }
        Task { @MainActor [weak self] in
            let value = try? await webView.callAsyncJavaScript(
                "return await window[name](...values);",
                arguments: ["name": function, "values": arguments],
                in: nil,
                contentWorld: .page
            )
            self?.pageQuestions.removeValue(forKey: id)?(PageAnswer(value, missing: "OTS 没有回应，打开看一下有没有存进去"))
        }
    }

    private func nativeRects(from values: [[String: Any]], in view: NSView) -> [NSRect] {
        // 页面坐标是 CSS 像素，缩放后要乘上 pageZoom 才是窗口里的点。
        let zoom = webView?.pageZoom ?? 1
        return values.compactMap { value in
            guard let cssX = finiteNumber(value["x"]),
                  let cssY = finiteNumber(value["y"]),
                  let cssWidth = finiteNumber(value["width"]),
                  let cssHeight = finiteNumber(value["height"]),
                  cssWidth > 0, cssHeight > 0 else { return nil }
            let x = cssX * zoom, y = cssY * zoom, width = cssWidth * zoom, height = cssHeight * zoom
            let rect = NSRect(x: x, y: view.bounds.height - y - height, width: width, height: height)
                .intersection(view.bounds)
            return rect.isNull || rect.isEmpty ? nil : rect
        }
    }

    private func finiteNumber(_ value: Any?) -> CGFloat? {
        guard let number = value as? NSNumber else { return nil }
        let result = number.doubleValue
        guard result.isFinite else { return nil }
        return CGFloat(result)
    }

    private func createMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(NSMenuItem(title: "关于外贸订单跟进系统", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: ""))
        appMenu.addItem(NSMenuItem.separator())
        let settingsItem = NSMenuItem(title: "设置…", action: #selector(openSettingsFromMenu(_:)), keyEquivalent: ",")
        settingsItem.target = self
        appMenu.addItem(settingsItem)
        let updateItem = NSMenuItem(title: "检查更新…", action: #selector(checkForUpdatesFromMenu(_:)), keyEquivalent: "")
        updateItem.target = self
        appMenu.addItem(updateItem)
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(NSMenuItem(title: "隐藏外贸订单跟进系统", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"))
        let hideOthers = NSMenuItem(title: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.option, .command]
        appMenu.addItem(hideOthers)
        appMenu.addItem(NSMenuItem(title: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: ""))
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(NSMenuItem(title: "退出外贸订单跟进系统", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(NSMenuItem(title: "撤销", action: Selector(("undo:")), keyEquivalent: "z"))
        editMenu.addItem(NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "Z"))
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(NSMenuItem(title: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "显示")
        let zoomIn = NSMenuItem(title: "放大", action: #selector(zoomInFromMenu(_:)), keyEquivalent: "=")
        let zoomInPlus = NSMenuItem(title: "放大", action: #selector(zoomInFromMenu(_:)), keyEquivalent: "+")
        // 隐藏项照样响应快捷键：⌘= 和 ⌘+ 都能放大。
        zoomInPlus.isHidden = true
        let zoomOut = NSMenuItem(title: "缩小", action: #selector(zoomOutFromMenu(_:)), keyEquivalent: "-")
        let zoomDefault = NSMenuItem(title: "默认大小（90%）", action: #selector(zoomDefaultFromMenu(_:)), keyEquivalent: "0")
        let zoomActual = NSMenuItem(title: "实际大小（100%）", action: #selector(zoomActualFromMenu(_:)), keyEquivalent: "")
        for item in [zoomIn, zoomInPlus, zoomOut, zoomDefault, zoomActual] {
            item.target = self
            viewMenu.addItem(item)
        }
        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        // 「窗口」菜单：⌘M、⌘W、⌃⌘F 靠菜单项才生效（附件窗口以前只能用鼠标关）。关闭主窗口：软件留在菜单栏，或者退出（见 windowShouldClose）。
        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(NSMenuItem(title: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"))
        windowMenu.addItem(NSMenuItem(title: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: ""))
        let fullScreenItem = NSMenuItem(title: "进入全屏幕", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreenItem.keyEquivalentModifierMask = [.control, .command]
        windowMenu.addItem(fullScreenItem)
        windowMenu.addItem(NSMenuItem(title: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"))
        windowMenu.addItem(NSMenuItem.separator())
        windowMenu.addItem(NSMenuItem(title: "前置全部窗口", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: ""))
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = mainMenu
    }

    @objc private func openSettingsFromMenu(_ sender: Any?) {
        guard !updatePreparing else { return }
        showMainWindow()
        guard appHasLoaded else { return }
        webView?.evaluateJavaScript("window.setPage && window.setPage('settings')", completionHandler: nil)
    }

    @objc private func zoomInFromMenu(_ sender: Any?) { setUiZoom(uiZoom + 0.05) }
    @objc private func zoomOutFromMenu(_ sender: Any?) { setUiZoom(uiZoom - 0.05) }
    @objc private func zoomDefaultFromMenu(_ sender: Any?) { setUiZoom(Self.uiZoomDefault) }
    @objc private func zoomActualFromMenu(_ sender: Any?) { setUiZoom(1) }

    /// 改缩放：记住、应用到网页，并告诉页面（设置页的「界面大小」、侧栏顶部留白跟着变）。
    private func setUiZoom(_ value: Double) {
        let zoom = Self.clampZoom(value)
        UserDefaults.standard.set(zoom, forKey: Self.uiZoomKey)
        guard let webView else { return }
        installUserScripts(webView.configuration.userContentController)
        webView.pageZoom = CGFloat(zoom)
        webView.evaluateJavaScript("window.__otsUiZoom = \(zoom); window.otsUiZoomChanged && window.otsUiZoomChanged(\(zoom));")
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if url.absoluteString == "about:blank" || originPolicy?.contains(url) == true {
            decisionHandler(.allow)
            return
        }

        decisionHandler(.cancel)
        let userInitiated = navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil
        if userInitiated, originPolicy?.mayOpenExternally(url) == true {
            NSWorkspace.shared.open(url)
        }
    }

    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard navigationAction.targetFrame == nil,
              let url = navigationAction.request.url else { return nil }
        guard originPolicy?.contains(url) == true else {
            // window.open 打开的外部网址（物流官网等）交给默认浏览器；以前直接返回 nil，点了没反应。
            if originPolicy?.mayOpenExternally(url) == true { NSWorkspace.shared.open(url) }
            return nil
        }

        let popup = WKWebView(frame: NSRect(x: 0, y: 0, width: 960, height: 720), configuration: configuration)
        popup.navigationDelegate = self
        popup.uiDelegate = self
        let popupWindow = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 960, height: 720),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        popupWindow.title = "订单附件"
        popupWindow.contentView = popup
        popupWindow.center()
        popupWindow.makeKeyAndOrderFront(nil)
        auxiliaryWindows.append(popupWindow)
        return popup
    }

    /// `<input type="file">`（导入 JSON、导入数据文件）需要 App 自己弹选择框；不实现时 WebKit 当作用户点了取消，按钮没反应。
    func webView(_ webView: WKWebView,
                 runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.prompt = "选择"
        guard let window = webView.window else {
            completionHandler(panel.runModal() == .OK ? panel.urls : nil)
            return
        }
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    /// WebKit's page process died (memory pressure, a WebKit bug): reload instead of a blank window.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === self.webView, let identity = localIdentity else { return }
        appHasLoaded = false
        pageBooted = false
        reloadedAfterCrash = true
        loadApp(identity: identity)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === self.webView,
              let url = webView.url,
              originPolicy?.contains(url) == true else { return }
        appHasLoaded = true
        setFullScreenClass(window?.styleMask.contains(.fullScreen) == true)
        if reloadedAfterCrash {
            reloadedAfterCrash = false
            showPageToast("页面意外关闭，已重新载入")
        }
        sayBackendFellBack()
        updater.pageDidLoad()
        if !checkedForUpdatesAtLaunch {
            checkedForUpdatesAtLaunch = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                self?.updater.checkForUpdates(userInitiated: false)
            }
        }
    }

    @objc private func checkForUpdatesFromMenu(_ sender: Any?) {
        // The answer is drawn on the page's button.
        showMainWindow()
        updater.checkForUpdates(userInitiated: true)
    }

    private var updatePreparing = false
    private var updatePreparationSheet: NSPanel?

    /// Same save flush as quitting, but a failed save cancels the update instead of asking.
    /// After the save, the database is backed up ("安装更新前"), so a new version that damages
    /// data on its first start still leaves a fresh copy. A failed backup cancels the update.
    private func prepareForUpdateRelaunch(_ completion: @escaping @MainActor (String?) -> Void) {
        guard !terminationInProgress else {
            completion("正在退出软件，已取消本次更新。")
            return
        }
        guard let window, window.attachedSheet == nil else {
            completion("请先关闭当前对话框，再安装更新。")
            return
        }
        // Keep keyboard, mouse and edit-menu actions out of the page from the last flush through quit.
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 340, height: 62),
                            styleMask: [.titled], backing: .buffered, defer: false)
        panel.title = "准备更新"
        let label = NSTextField(labelWithString: "正在保存并备份数据，请稍候…")
        label.sizeToFit()
        label.setFrameOrigin(NSPoint(x: 20, y: 22))
        panel.contentView?.addSubview(label)
        updatePreparationSheet = panel
        window.beginSheet(panel)
        terminationInProgress = true
        updatePreparing = true
        flushPendingSave { [weak self] result in
            guard let self else { return }
            guard case .success = result else {
                self.finishUpdatePreparation(blocker: "数据还没确认保存，已取消本次更新。", completion: completion)
                return
            }
            Task { @MainActor [weak self] in
                guard let self else { return }
                let blocker = await self.backupBeforeUpdate()
                self.finishUpdatePreparation(blocker: blocker, completion: completion)
            }
        }
    }

    private func finishUpdatePreparation(blocker: String?, completion: @escaping @MainActor (String?) -> Void) {
        completion(blocker)
        // A successful handoff has already taken the sheet off (see `quit`). On cancellation or installer
        // failure the completion returns without allowing termination, so restore access to the page.
        if !allowTermination { endUpdatePreparationSheet() }
        terminationInProgress = false
        updatePreparing = false
        // The update did not quit the app (cancelled, or the installer failed to start): a ⌘Q pressed
        // meanwhile is answered "no" so AppKit is not left waiting.
        if !allowTermination && terminationReplyPending {
            terminationReplyPending = false
            NSApp.reply(toApplicationShouldTerminate: false)
        }
    }

    private func endUpdatePreparationSheet() {
        if let sheet = updatePreparationSheet { window?.endSheet(sheet) }
        updatePreparationSheet = nil
    }

    @MainActor
    private func backupBeforeUpdate() async -> String? {
        guard appHasLoaded, let webView else { return nil }
        do {
            let value = try await webView.callAsyncJavaScript(
                "if (typeof window.otsBackupBeforeUpdate !== 'function') return true; return await window.otsBackupBeforeUpdate();",
                arguments: [:],
                in: nil,
                contentWorld: .page
            )
            if (value as? Bool) == true { return nil }
            let reason = (value as? String) ?? "未知原因"
            return "更新前的数据备份没有完成（\(reason)），已取消本次更新。"
        } catch {
            return "更新前的数据备份没有完成（\(error.localizedDescription)），已取消本次更新。"
        }
    }

    /// Asked before every install (button, menu or notification): what changes, and that the app restarts.
    @MainActor
    private func confirmUpdate(version: String, notes: String) async -> Bool {
        let current = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        var message = "当前是 V\(current)。安装时会先保存并备份数据，然后关闭软件、换上新版本并重新打开，大约需要一分钟。"
        // Plain loop with explicit types: the chained map/filter version was too slow for the type checker.
        var lines: [String] = []
        for rawLine in notes.split(separator: "\n") {
            var line: String = String(rawLine).trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("**Full Changelog**") { continue }
            if line.hasPrefix("## ") { line = String(line.dropFirst(3)) }
            if line.count > 120 { line = String(line.prefix(120)) + "…" }
            lines.append(line)
        }
        if !lines.isEmpty {
            message += "\n\n这个版本的改动：\n" + lines.prefix(5).joined(separator: "\n")
        }
        return await presentDialog(AppDialog(
            title: "发现新版本 V\(version)",
            message: message,
            sub: "软件更新",
            confirmText: "现在安装并重启",
            cancelText: "以后再说"
        ))
    }

    /// Unsaved forms stop an update before anything is downloaded.
    @MainActor
    private func unsavedFormsBlocker() async -> String? {
        guard appHasLoaded, let webView else { return nil }
        let value = try? await webView.callAsyncJavaScript(
            "return typeof window.otsUnsavedForms === 'function' ? window.otsUnsavedForms() : [];",
            arguments: [:],
            in: nil,
            contentWorld: .page
        )
        guard let forms = value as? [String], !forms.isEmpty else { return nil }
        return "\(forms.joined(separator: "、")) 里还有没保存的修改，已取消本次更新。请先保存或关闭，再点「更新」。"
    }

    private func startLocalServer() {
        guard let resources = Bundle.main.resourceURL else {
            showError("未找到应用资源目录。")
            return
        }
        let server = resources.appendingPathComponent("server.js")
        guard FileManager.default.fileExists(atPath: server.path) else {
            showError("未找到软件后台的文件。")
            return
        }
        guard let node = bundledProgram("node-runtime") else {
            showError("未找到内置 Node.js，无法启动软件后台。")
            return
        }
        let backends = Backends(
            rust: bundledProgram("ots-server").map { Backend(program: $0, isRust: true) },
            node: Backend(program: node, isRust: false),
            server: server,
            resources: resources,
            version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        )
        startupQueue.async { [weak self] in
            self?.launchServer(backends)
        }
    }

    nonisolated private static var backendSwitchFile: URL {
        AppUpdater.supportDirectory.appendingPathComponent(BackendSwitch.fileName)
    }

    /// The Rust backend first, unless it failed in this version before; Node when it does not get going.
    nonisolated private func launchServer(_ backends: Backends) {
        var order = Self.nodeOnly(backends)
        var fault: Fault?
        let history = BackendSwitch(file: Self.backendSwitchFile)
        if let rust = backends.rust, history.mayRunRust(version: backends.version) {
            switch history.backup == nil ? backUpBeforeRust(backends) : .done {
            case .done: order = [rust, rust] + order
            case .failed(let why): fault = why
            case .locked: return showServerFailure(Self.serverLockedMessage)
            }
        }
        launchServerWithRetries(backends, order: order, fault: fault)
    }

    nonisolated private static func nodeOnly(_ backends: Backends) -> [Backend] { Array(repeating: backends.node, count: 6) }

    /// The page got no orders although the Rust backend calls itself healthy, so it is read-only and has nothing to
    /// save. Node may be able to read them: it takes over and the page is loaded again.
    private func leaveRustBackend() {
        guard let backends = pageFromRust else { return }
        pageFromRust = nil
        unreadable = (backends, Fault(reason: "the page could not read the orders", output: recentServerOutput()))
        startupQueue.async { [weak self] in
            guard let self, !self.shouldStopServer() else { return }
            if let process = self.currentServerProcess() {
                self.clearServerProcess(if: process)
                self.terminate(process, timeout: 3)
            }
            self.launchServerWithRetries(backends, order: Self.nodeOnly(backends))
        }
    }

    private enum BackupResult { case done, locked, failed(Fault) }

    /// Node, which knows this data, copies it once before another program writes to it. A backup folder on a drive that
    /// does not answer must not keep the window empty: after a minute (an update waits two for the page) Node just runs,
    /// and this version does not try again, or every start would take that minute.
    nonisolated private func backUpBeforeRust(_ backends: Backends) -> BackupResult {
        let process = configuredServerProcess(backends.node, backends: backends, identity: .random(), task: "backup-before-rust")
        let printed = Pipe()
        process.standardOutput = printed
        do { try process.run() } catch {
            return .failed(Fault(reason: "backup: \(error.localizedDescription)", final: false, said: false))
        }
        setServerProcess(process)
        let deadline = Date().addingTimeInterval(60)
        while process.isRunning, Date() < deadline, !shouldStopServer() { Thread.sleep(forTimeInterval: 0.05) }
        let ended = !process.isRunning
        terminate(process, timeout: 0.75)
        clearServerProcess(if: process)
        guard ended else {
            return .failed(Fault(reason: "backup: not done after a minute", output: recentServerOutput(), said: false))
        }
        if process.terminationStatus == Self.serverLockedExitCode { return .locked }
        // One short line, so it waited in the pipe.
        let name = String(decoding: printed.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            .split(separator: "\n").last.map(String.init) ?? ""
        guard process.terminationStatus == 0, !name.isEmpty else {
            return .failed(Fault(reason: "backup: status \(process.terminationStatus)", output: recentServerOutput(), final: false, said: false))
        }
        var history = BackendSwitch(file: Self.backendSwitchFile)
        history.backupMade(name)
        try? history.write(to: Self.backendSwitchFile)
        return .done
    }

    /// `fault`: why Node has to do it although the app has the Rust backend.
    nonisolated private func launchServerWithRetries(_ backends: Backends, order: [Backend], fault: Fault? = nil) {
        var lastFailure = "服务未响应"
        var fault = fault
        // 先试上次成功的端口：端口不变，网页的 localStorage（主题、配色、通知已读）才能跨启动保留。
        let preferredPort = UserDefaults.standard.object(forKey: serverPortDefaultsKey) as? Int
        for (attempt, backend) in order.enumerated() {
            if shouldStopServer() { return }
            let identity = attempt == 0 ? LocalServiceIdentity.random(preferredPort: preferredPort) : LocalServiceIdentity.random()
            let process = configuredServerProcess(backend, backends: backends, identity: identity)
            do {
                try process.run()
                setServerProcess(process)
            } catch {
                lastFailure = error.localizedDescription
                if backend.isRust { fault = Fault(reason: lastFailure) }
                continue
            }

            let probe = waitForHealthyServer(identity: identity, process: process, timeout: 12)
            if Self.serves(backend, probe) {
                watchServer(process, backend: backend, backends: backends, identity: identity)
                UserDefaults.standard.set(identity.port, forKey: serverPortDefaultsKey)
                if !backend.isRust, probe.databaseReady, let fault { noteFallback(backends, fault) }
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.shouldStopServer() else { return }
                    self.localIdentity = identity
                    self.originPolicy = LocalOriginPolicy(port: identity.port)
                    self.pageFromRust = backend.isRust ? backends : nil
                    self.loadApp(identity: identity)
                }
                return
            }
            lastFailure = probe.healthy ? "the database did not open" : probe.message
            terminate(process, timeout: 0.75)
            clearServerProcess(if: process)
            // Another copy of the app holds the data folder: a new port will not help.
            if !process.isRunning, process.terminationStatus == Self.serverLockedExitCode {
                lastFailure = Self.serverLockedMessage
                break
            }
            if backend.isRust { fault = Fault(reason: lastFailure, output: recentServerOutput()) }
        }
        showServerFailure(lastFailure)
    }

    /// Node may be able to open what the Rust backend cannot; only when it cannot either is the data at fault, and the
    /// page says so.
    nonisolated private static func serves(_ backend: Backend, _ probe: (healthy: Bool, databaseReady: Bool, message: String)) -> Bool {
        probe.healthy && (probe.databaseReady || !backend.isRust)
    }

    nonisolated private static let serverLockedMessage = "另一个外贸订单跟进系统正在使用这份数据。请先退出另一个窗口，再点「重试」。"

    nonisolated private func showServerFailure(_ failure: String) {
        let diagnostic = recentServerOutput()
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.shouldStopServer() else { return }
            let detail = diagnostic.isEmpty ? failure : "\(failure)\n\n\(diagnostic)"
            self.showError("软件后台启动失败：\(detail)")
        }
    }

    /// Node has taken over: kept for a later version, and said once on the page.
    nonisolated private func noteFallback(_ backends: Backends, _ fault: Fault) {
        FileHandle.standardError.write(Data("OTS: back on Node: \(fault.reason)\n".utf8))
        var history = BackendSwitch(file: Self.backendSwitchFile)
        history.fellBack(version: backends.version, reason: fault.reason, output: fault.output, final: fault.final)
        try? history.write(to: Self.backendSwitchFile)
        guard fault.said else { return }
        DispatchQueue.main.async { [weak self] in
            self?.backendFellBack = true
            self?.sayBackendFellBack()
        }
    }

    private func sayBackendFellBack() {
        guard backendFellBack, pageBooted, appHasLoaded else { return }
        backendFellBack = false
        // Long enough to outlast the page's own 「数据库已恢复保存」, which comes a moment later and lies on top.
        webView?.evaluateJavaScript("""
        window.uiToast?.('新后台出了点问题，已自动换回原来的后台，照常用就行', { tone:'info', ms:15000 });
        document.querySelector('#toast .toast-item') !== null
        """) { shown, _ in
            guard shown as? Bool == true else { return }
            FileHandle.standardError.write(Data("OTS: the page says that Node took over\n".utf8))
        }
    }

    nonisolated private func configuredServerProcess(_ backend: Backend,
                                         backends: Backends,
                                         identity: LocalServiceIdentity,
                                         task: String? = nil) -> Process {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: backend.program)
        // The Rust backend has no use for the path, but the lock on the data folder knows a server by the word server.js.
        process.arguments = [backends.server.path] + (task.map { [$0] } ?? [])
        let parentEnvironment = ProcessInfo.processInfo.environment
        var environment: [String: String] = [:]
        for key in ["HOME", "TMPDIR", "LANG", "LC_CTYPE", "TRADE_APP_DATA_DIR"] {
            if let value = parentEnvironment[key] { environment[key] = value }
        }
        environment["TRADE_APP_NO_OPEN"] = "1"
        // The server exits by itself when this app is gone (force quit, crash), instead of
        // staying behind on the port and the database.
        environment["TRADE_APP_EXIT_WITH_PARENT"] = "1"
        // A fault inside the Rust backend ends it, so that Node can take over.
        if backend.isRust { environment["TRADE_EXIT_ON_PANIC"] = "1" }
        environment["TRADE_APP_PORT"] = String(identity.port)
        environment["TRADE_API_TOKEN"] = identity.apiToken
        environment["TRADE_INSTANCE_NONCE"] = identity.instanceNonce
        environment["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        process.environment = environment
        process.currentDirectoryURL = backends.resources

        let outputPipe = Pipe()
        let errorPipe = Pipe()
        process.standardOutput = outputPipe
        process.standardError = errorPipe
        captureOutput(from: outputPipe.fileHandleForReading)
        captureOutput(from: errorPipe.fileHandleForReading)
        return process
    }

    /// The local server died while the app is running: start it again on the same port with the same
    /// token, so the page keeps working and its pending save retries. If that port fails, start over
    /// (new port, page reloads). More than 3 restarts in 5 minutes: stop and say so.
    /// A Rust backend that ended by its own fault is followed by Node, for the rest of this version.
    nonisolated private func watchServer(_ process: Process, backend: Backend, backends: Backends,
                                         identity: LocalServiceIdentity) {
        process.terminationHandler = { [weak self] ended in
            let pid = ended.processIdentifier
            let status = ended.terminationStatus
            let failed = BackendSwitch.failed(status: status, signalled: ended.terminationReason == .uncaughtSignal)
            self?.startupQueue.async { [weak self] in
                self?.restartServerIfNeeded(endedPID: pid, status: status, failed: failed, backend: backend,
                                            backends: backends, identity: identity)
            }
        }
    }

    nonisolated private func restartServerIfNeeded(endedPID: Int32, status: Int32, failed: Bool, backend: Backend,
                                                   backends: Backends, identity: LocalServiceIdentity) {
        processLock.lock()
        let isCurrent = serverProcess?.processIdentifier == endedPID
        let stopped = stopping
        let now = Date()
        serverRestarts = serverRestarts.filter { now.timeIntervalSince($0) < 300 }
        let allowed = serverRestarts.count < 3
        if isCurrent && !stopped && allowed { serverRestarts.append(now) }
        processLock.unlock()
        guard isCurrent, !stopped else { return }
        // Stopped by somebody else again and again: Node may fare better.
        let failed = failed || (backend.isRust && !allowed)
        guard allowed || backend.isRust else {
            let diagnostic = recentServerOutput()
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.shouldStopServer() else { return }
                let detail = diagnostic.isEmpty ? "" : "\n\n\(diagnostic)"
                self.showError("软件后台反复意外退出（状态 \(status)），已停止自动重启。\(detail)")
            }
            return
        }
        let next = failed ? backends.node : backend
        if backend.isRust, failed {
            noteFallback(backends, Fault(reason: "ended with \(status)", output: recentServerOutput()))
        }
        let process = configuredServerProcess(next, backends: backends, identity: identity)
        do {
            try process.run()
            setServerProcess(process)
            if Self.serves(next, waitForHealthyServer(identity: identity, process: process, timeout: 12)) {
                watchServer(process, backend: next, backends: backends, identity: identity)
                return
            }
            terminate(process, timeout: 0.75)
            clearServerProcess(if: process)
        } catch {}
        launchServer(backends)
    }

    nonisolated private func captureOutput(from handle: FileHandle) {
        handle.readabilityHandler = { [weak self] readable in
            let data = readable.availableData
            if data.isEmpty {
                readable.readabilityHandler = nil
                return
            }
            guard let text = String(data: data, encoding: .utf8) else { return }
            self?.processLock.lock()
            self?.serverOutput.append(text)
            if let count = self?.serverOutput.count, count > 8_000 {
                self?.serverOutput.removeFirst(count - 8_000)
            }
            self?.processLock.unlock()
        }
    }

    nonisolated private func waitForHealthyServer(identity: LocalServiceIdentity,
                                      process: Process,
                                      timeout: TimeInterval) -> (healthy: Bool, databaseReady: Bool, message: String) {
        let deadline = Date().addingTimeInterval(timeout)
        var lastMessage = "等待健康检查超时"
        while Date() < deadline, process.isRunning, !shouldStopServer() {
            let result = healthProbe(identity: identity)
            if result.healthy { return result }
            lastMessage = result.message
            Thread.sleep(forTimeInterval: 0.1)
        }
        if !process.isRunning {
            lastMessage = "服务进程提前退出（状态 \(process.terminationStatus)）"
        }
        return (false, false, lastMessage)
    }

    nonisolated private func healthProbe(identity: LocalServiceIdentity) -> (healthy: Bool, databaseReady: Bool, message: String) {
        // 先不带令牌问：端口上要是别的程序（服务刚退出、端口被抢），令牌不能先交给它。
        // 只有拿着令牌的服务算得出这次随机 challenge 的 proof（服务端见 request-guard.js healthProof）。
        let challenge = HealthProof.newChallenge()
        let first = fetchHealth(port: identity.port, query: "challenge=\(challenge)", bearer: nil)
        guard let body = first.body else { return (false, false, first.message) }
        guard HealthProof.matches(body["proof"] as? String, apiToken: identity.apiToken,
                                  instanceNonce: identity.instanceNonce, challenge: challenge) else {
            return (false, false, "端口响应者身份不匹配")
        }
        // An authenticated service with an unavailable database can serve the read-only recovery UI.
        if body["ok"] as? Bool == true || (body["ok"] as? Bool == false && body["storageMode"] as? String == "error") {
            return (true, body["ok"] as? Bool == true, "")
        }
        // 数据库出错时服务端回 500：身份已经确认，再带令牌取一次，让用户看到真正的原因（storageError）。
        let detail = fetchHealth(port: identity.port, query: nil, bearer: identity.apiToken).body
        let message = detail?["storageError"] as? String
            ?? (detail?["integrity"] as? [String: Any])?["message"] as? String
            ?? "数据库健康检查失败"
        return (false, false, message)
    }

    nonisolated private func fetchHealth(port: Int, query: String?, bearer: String?) -> (body: [String: Any]?, message: String) {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/health" + (query.map { "?\($0)" } ?? "")) else {
            return (nil, "健康检查 URL 无效")
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 0.75)
        if let bearer {
            request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        }

        let semaphore = DispatchSemaphore(value: 0)
        let result = HealthResponseBox()
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 0.75
        config.timeoutIntervalForResource = 1
        let session = URLSession(configuration: config)
        session.dataTask(with: request) { data, response, error in
            defer { semaphore.signal() }
            // 数据库出错时服务端回 500，但正文照样是 JSON：读出来交给调用方。
            guard error == nil,
                  response is HTTPURLResponse,
                  let data,
                  let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                result.set(body: nil, message: error?.localizedDescription ?? "健康检查未返回有效 JSON")
                return
            }
            result.set(body: body, message: "")
        }.resume()
        _ = semaphore.wait(timeout: .now() + 1.1)
        session.invalidateAndCancel()
        return result.value()
    }

    private func loadApp(identity: LocalServiceIdentity) {
        var components = URLComponents()
        components.scheme = "http"
        components.host = "127.0.0.1"
        components.port = identity.port
        components.path = "/trade-order-system.html"
        components.queryItems = [URLQueryItem(name: "token", value: identity.apiToken)]
        components.fragment = "dashboard"
        guard let url = components.url else {
            showError("本地应用地址生成失败。")
            return
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue("Bearer \(identity.apiToken)", forHTTPHeaderField: "Authorization")
        webView?.load(request)
    }

    private func beginTermination(replyToApplication: Bool) {
        terminationInProgress = true
        terminationReplyPending = replyToApplication
        flushPendingSave { [weak self] result in
            guard let self else { return }
            switch result {
            case .success:
                self.completeTermination(shouldTerminate: true)
            case .failure(let error):
                self.presentUnsavedExitWarning(error: error)
            }
        }
    }

    private func flushPendingSave(completion: @escaping (Result<Void, Error>) -> Void) {
        guard appHasLoaded, let webView else {
            completion(.success(()))
            return
        }

        let attemptID = UUID()
        flushAttemptID = attemptID
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            guard self?.flushAttemptID == attemptID else { return }
            self?.flushAttemptID = nil
            completion(.failure(TerminationError.saveTimedOut))
        }

        let script = """
        const flush = window.otsFlushBeforeQuit || window.flushPendingSave;
        if (typeof flush !== 'function') {
          throw new Error('页面未提供关闭前保存接口');
        }
        const saved = await flush();
        return saved !== false;
        """
        Task { @MainActor [weak self] in
            do {
                let value = try await webView.callAsyncJavaScript(
                    script,
                    arguments: [:],
                    in: nil,
                    contentWorld: .page
                )
                guard self?.flushAttemptID == attemptID else { return }
                self?.flushAttemptID = nil
                if (value as? Bool) == true {
                    completion(.success(()))
                } else {
                    completion(.failure(TerminationError.saveRejected))
                }
            } catch {
                guard self?.flushAttemptID == attemptID else { return }
                self?.flushAttemptID = nil
                completion(.failure(error))
            }
        }
    }

    private func presentUnsavedExitWarning(error: Error) {
        let request = AppDialog(
            title: "订单数据尚未确认保存",
            message: "\(error.localizedDescription)\n\n建议返回软件，确认“数据库已保存”后再退出。",
            sub: "退出软件",
            confirmText: "仍然退出",
            cancelText: "返回软件",
            danger: true
        )
        // A save that timed out may mean the page is stuck: ask the page first (2 s). If it answers,
        // the prompt is the page's own dialog like every other one; only a frozen page gets NSAlert.
        if (error as? TerminationError) == .saveTimedOut {
            probePageDialog(timeout: 2) { [weak self] responsive in
                guard let self else { return }
                if responsive {
                    Task { @MainActor [weak self] in
                        guard let self else { return }
                        self.completeTermination(shouldTerminate: await self.presentDialog(request))
                    }
                } else {
                    self.completeTermination(shouldTerminate: request.runNativeAlert())
                }
            }
            return
        }
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.completeTermination(shouldTerminate: await self.presentDialog(request))
        }
    }

    /// Whether the page still runs script and offers its dialog, answered within `timeout`.
    private func probePageDialog(timeout: TimeInterval, completion: @escaping (Bool) -> Void) {
        guard appHasLoaded, let webView else {
            completion(false)
            return
        }
        let probeID = UUID()
        dialogProbeID = probeID
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in
            guard self?.dialogProbeID == probeID else { return }
            self?.dialogProbeID = nil
            completion(false)
        }
        Task { @MainActor [weak self] in
            let value = try? await webView.callAsyncJavaScript(
                "return typeof window.nativeDialog === 'function';",
                arguments: [:],
                in: nil,
                contentWorld: .page
            )
            guard self?.dialogProbeID == probeID else { return }
            self?.dialogProbeID = nil
            completion((value as? Bool) == true)
        }
    }

    /// Draws the prompt with the page's own confirm dialog; NSAlert only when the page can't.
    @MainActor
    private func presentDialog(_ request: AppDialog) async -> Bool {
        if appHasLoaded, let webView {
            // 「退出 OTS」 in the menu bar comes while another app is in front, with the window closed or minimized: only an
            // active app gets its window over that one, and the question would wait behind it.
            showMainWindow()
            do {
                let value = try await webView.callAsyncJavaScript(
                    "if (typeof window.nativeDialog !== 'function') throw new Error('no dialog'); return await window.nativeDialog(options);",
                    arguments: ["options": request.options],
                    in: nil,
                    contentWorld: .page
                )
                return (value as? Bool) ?? false
            } catch {}
        }
        return request.runNativeAlert()
    }

    private func completeTermination(shouldTerminate: Bool) {
        terminationInProgress = false
        let replyPending = terminationReplyPending
        terminationReplyPending = false
        if shouldTerminate {
            allowTermination = true
            if replyPending {
                NSApp.reply(toApplicationShouldTerminate: true)
            } else {
                NSApp.terminate(nil)
            }
        } else if replyPending {
            NSApp.reply(toApplicationShouldTerminate: false)
        }
    }

    private func bundledProgram(_ name: String) -> String? {
        let path = Bundle.main.resourceURL?.appendingPathComponent(name).path
        return path.flatMap { FileManager.default.isExecutableFile(atPath: $0) ? $0 : nil }
    }

    nonisolated private func setServerProcess(_ process: Process) {
        processLock.lock()
        serverProcess = process
        processLock.unlock()
    }

    nonisolated private func clearServerProcess(if process: Process) {
        processLock.lock()
        if serverProcess === process {
            serverProcess = nil
        }
        processLock.unlock()
    }

    nonisolated private func currentServerProcess() -> Process? {
        processLock.lock()
        defer { processLock.unlock() }
        return serverProcess
    }

    nonisolated private func shouldStopServer() -> Bool {
        processLock.lock()
        defer { processLock.unlock() }
        return stopping
    }

    nonisolated private func recentServerOutput() -> String {
        processLock.lock()
        defer { processLock.unlock() }
        return serverOutput.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    nonisolated private func terminate(_ process: Process, timeout: TimeInterval) {
        guard process.isRunning else { return }
        process.terminate()
        let deadline = Date().addingTimeInterval(timeout)
        while process.isRunning, Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if process.isRunning {
            Darwin.kill(process.processIdentifier, SIGKILL)
            // The next server must not find it still holding the lock on the data folder.
            let gone = Date().addingTimeInterval(1)
            while process.isRunning, Date() < gone { Thread.sleep(forTimeInterval: 0.02) }
        }
    }

    /// Startup failure: 重试 starts the local server again; 退出 quits (it used to leave an empty window).
    private func showError(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "外贸订单跟进系统无法启动"
        alert.informativeText = message
        alert.alertStyle = .critical
        alert.addButton(withTitle: "重试")
        alert.addButton(withTitle: "退出")
        if alert.runModal() == .alertFirstButtonReturn {
            startLocalServer()
        } else {
            allowTermination = true
            NSApp.terminate(nil)
        }
    }
}

private final class HealthResponseBox: @unchecked Sendable {
    private let lock = NSLock()
    private var body: [String: Any]?
    private var message = "健康检查超时"

    func set(body: [String: Any]?, message: String) {
        lock.lock()
        self.body = body
        self.message = message
        lock.unlock()
    }

    func value() -> (body: [String: Any]?, message: String) {
        lock.lock()
        defer { lock.unlock() }
        return (body, message)
    }
}

/// One prompt: the page's confirm dialog draws it; NSAlert is only the fallback.
struct AppDialog: Sendable {
    var title: String
    var message: String
    var sub = "软件更新"
    var confirmText = "好"
    var cancelText = ""
    var danger = false

    var options: [String: Any] {
        ["title": title, "message": message, "sub": sub,
         "confirmText": confirmText, "cancelText": cancelText, "danger": danger]
    }

    @MainActor
    func runNativeAlert() -> Bool {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.alertStyle = danger ? .critical : .informational
        // A dangerous choice (仍然退出) is never the default: 返回软件 comes first and takes Return,
        // like the page's dialog, whose focus starts on the cancel button.
        if danger && !cancelText.isEmpty {
            alert.addButton(withTitle: cancelText)
            let confirm = alert.addButton(withTitle: confirmText)
            confirm.hasDestructiveAction = true
            return alert.runModal() == .alertSecondButtonReturn
        }
        alert.addButton(withTitle: confirmText)
        if !cancelText.isEmpty { alert.addButton(withTitle: cancelText) }
        return alert.runModal() == .alertFirstButtonReturn
    }
}

private enum TerminationError: LocalizedError {
    case saveTimedOut
    case saveRejected

    var errorDescription: String? {
        switch self {
        case .saveTimedOut:
            return "等待数据库保存超过 10 秒。"
        case .saveRejected:
            return "页面报告本次保存没有完成。"
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
app.run()
