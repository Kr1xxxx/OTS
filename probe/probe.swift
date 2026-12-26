import Cocoa
let mode = CommandLine.arguments[1]
func say(_ s: String) { print("[\(mode)] \(s)"); fflush(stdout) }
func order() -> String {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  return list.filter { ($0[kCGWindowLayer as String] as? Int) == 0 }.map { "\($0[kCGWindowOwnerName as String] ?? "?")" }.joined(separator: " > ")
}
final class D: NSObject, NSApplicationDelegate {
  var w: NSWindow!; var p: NSPanel!
  func after(_ s: Double, _ f: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + s, execute: f) }
  func applicationDidFinishLaunching(_ n: Notification) {
    w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700), styleMask: [.titled, .closable], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false; w.center(); w.makeKeyAndOrderFront(nil)
    after(20) { say("STILL RUNNING after 20 s: terminate did nothing"); exit(9) }
    after(2) { self.w.orderOut(nil)
      let t = Process(); t.executableURL = URL(fileURLWithPath: "/usr/bin/open"); t.arguments = ["-a", "TextEdit", "/tmp/probe.txt"]; try? t.run() }
    after(7) {
      say("hidden: visible=\(self.w.isVisible) appActive=\(NSApp.isActive) order: \(order())")
      if mode.hasPrefix("front") {
        if mode == "front-activate" { NSApp.activate(ignoringOtherApps: true) }
        self.w.makeKeyAndOrderFront(nil)
        self.after(2) { say("after makeKeyAndOrderFront: active=\(NSApp.isActive) key=\(self.w.isKeyWindow) order: \(order())"); NSApp.terminate(nil) }
        return
      }
      self.p = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 340, height: 62), styleMask: [.titled], backing: .buffered, defer: false)
      self.w.beginSheet(self.p)
      say("sheet begun: attached=\(self.w.attachedSheet != nil) windowVisible=\(self.w.isVisible) sheetVisible=\(self.p.isVisible)")
      self.after(2) {
        say("2 s later: attached=\(self.w.attachedSheet != nil) windowVisible=\(self.w.isVisible) sheetVisible=\(self.p.isVisible) order: \(order())")
        if mode != "sheet-left-on" { self.w.endSheet(self.p) }
        say("before terminate: attached=\(self.w.attachedSheet != nil)")
        NSApp.terminate(nil)
        say("terminate returned")
      }
    }
  }
  func applicationShouldTerminate(_ s: NSApplication) -> NSApplication.TerminateReply { say("applicationShouldTerminate"); return .terminateNow }
  func applicationWillTerminate(_ n: Notification) { say("QUIT") }
}
let d = D(); NSApplication.shared.delegate = d; NSApp.setActivationPolicy(.regular); NSApp.activate(ignoringOtherApps: true); NSApp.run()
