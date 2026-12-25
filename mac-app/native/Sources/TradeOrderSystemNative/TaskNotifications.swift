import Cocoa
import TradeOrderSystemCore
@preconcurrency import UserNotifications

/// Announces timed tasks through macOS, so a reminder shows while the app is behind other windows or not running.
/// The page owns the tasks and sends the coming ones after every change; this class only keeps the system's schedule
/// equal to that list. Without permission nothing is scheduled: the page still shows its own toast, and the Dock icon
/// bounces once instead (`dueWithoutPermission`).
final class TaskNotifications: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    /// Nil when the program does not run from an .app bundle (`swift run`): `current()` raises an exception there.
    private let center: UNUserNotificationCenter?
    /// Called on the main thread with the task's id when its notification is clicked.
    private let open: @MainActor @Sendable (String) -> Void
    /// The newest list; an answer from the system that arrives late must not schedule an older one.
    private let lock = NSLock()
    private var wanted: [TaskReminder] = []

    init(open: @escaping @MainActor @Sendable (String) -> Void) {
        let bundled = Bundle.main.bundleIdentifier != nil && Bundle.main.bundleURL.pathExtension == "app"
        center = bundled ? UNUserNotificationCenter.current() : nil
        self.open = open
        super.init()
        // Has to be set before launching finishes, or a click that starts the app is not delivered.
        center?.delegate = self
    }

    func update(_ reminders: [TaskReminder]) {
        guard let center else { return }
        lock.withLock { wanted = reminders }
        center.getNotificationSettings { [self] settings in
            switch settings.authorizationStatus {
            case .notDetermined:
                // The system asks only once there is something to announce, never at a plain start.
                guard !current().isEmpty else { return }
                center.requestAuthorization(options: [.alert, .sound]) { [self] granted, _ in
                    if granted { schedule(in: center) }
                }
            case .denied:
                return
            default:
                schedule(in: center)
            }
        }
    }

    private func current() -> [TaskReminder] { lock.withLock { wanted } }

    private func schedule(in center: UNUserNotificationCenter) {
        center.getPendingNotificationRequests { [self] requests in
            let reminders = current()
            let pending = Dictionary(requests.map { ($0.identifier, $0) }, uniquingKeysWith: { _, last in last })
            let names = Set(reminders.map(\.identifier))
            center.removePendingNotificationRequests(withIdentifiers: pending.keys.filter {
                TaskReminder.taskID(fromIdentifier: $0) != nil && !names.contains($0)
            })
            for reminder in reminders {
                // An unchanged one stays as it is: replacing it in the very minute it is due would lose it.
                if let old = pending[reminder.identifier], Self.matches(old, reminder) { continue }
                let content = UNMutableNotificationContent()
                content.title = reminder.title
                content.body = reminder.body
                content.sound = .default
                let trigger = UNCalendarNotificationTrigger(dateMatching: reminder.dateComponents, repeats: false)
                // Already past (the page keeps the current minute in its list): the system would never fire it.
                guard trigger.nextTriggerDate() != nil else { continue }
                center.add(UNNotificationRequest(identifier: reminder.identifier, content: content, trigger: trigger))
            }
        }
    }

    private static func matches(_ request: UNNotificationRequest, _ reminder: TaskReminder) -> Bool {
        guard let date = (request.trigger as? UNCalendarNotificationTrigger)?.dateComponents else { return false }
        return request.content.title == reminder.title && request.content.body == reminder.body
            && date.year == reminder.year && date.month == reminder.month && date.day == reminder.day
            && date.hour == reminder.hour && date.minute == reminder.minute
    }

    /// The page says a task is due. With permission the system announces it; without it the Dock icon bounces once
    /// (macOS ignores the request while the app is in front).
    func dueWithoutPermission() {
        let bounce: @Sendable () -> Void = {
            DispatchQueue.main.async { _ = NSApp.requestUserAttention(.informationalRequest) }
        }
        guard let center else { return bounce() }
        center.getNotificationSettings { settings in
            if settings.authorizationStatus != .authorized { bounce() }
        }
    }

    // MARK: UNUserNotificationCenterDelegate

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        nonisolated(unsafe) let completionHandler = completionHandler
        DispatchQueue.main.async {
            // In front, the page has just shown its own toast: keep a copy in Notification Centre, no second banner.
            completionHandler(NSApp.isActive ? [.list] : [.banner, .list, .sound])
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        nonisolated(unsafe) let completionHandler = completionHandler
        let clicked = response.actionIdentifier == UNNotificationDefaultActionIdentifier
        let taskID = TaskReminder.taskID(fromIdentifier: response.notification.request.identifier)
        DispatchQueue.main.async { [open] in
            if clicked, let taskID { open(taskID) }
            completionHandler()
        }
    }
}
