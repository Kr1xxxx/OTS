import Cocoa
setbuf(stdout, nil)
let label = CommandLine.arguments[1]
func say(_ s: String) { print("[\(label)] \(Date()) \(s)") }
say("tz \(TimeZone.current.identifier) \(TimeZone.current.secondsFromGMT()) cf \(CFTimeZoneGetName(CFTimeZoneCopySystem())!) startOfDay \(Calendar.current.startOfDay(for: Date()))")
NotificationCenter.default.addObserver(forName: .NSCalendarDayChanged, object: nil, queue: nil) { _ in say("DAY CHANGED main=\(Thread.isMainThread)") }
NotificationCenter.default.addObserver(forName: .NSSystemClockDidChange, object: nil, queue: nil) { _ in say("clock changed main=\(Thread.isMainThread)") }
if CommandLine.arguments.count > 2 { NSApplication.shared.setActivationPolicy(.regular); NSApplication.shared.run() } else { RunLoop.main.run() }
