import Foundation

/// One timed task the page asks macOS to announce ("taskReminders" message, `syncTaskReminders()` in the page).
public struct TaskReminder: Equatable, Sendable {
    /// Notification identifiers start with this, so the app only ever removes its own task reminders.
    public static let identifierPrefix = "my-task-"
    /// macOS keeps at most 64 pending notifications per app.
    public static let limit = 60

    public let taskID: String
    /// Wall-clock time without a time zone, like the task itself: 15:00 stays 15:00 wherever the Mac is.
    public let year, month, day, hour, minute: Int
    public let title: String
    public let body: String

    public var identifier: String { Self.identifierPrefix + taskID }
    public var dateComponents: DateComponents {
        DateComponents(year: year, month: month, day: day, hour: hour, minute: minute)
    }

    /// The task a notification belongs to, nil when it is not a task reminder.
    public static func taskID(fromIdentifier identifier: String) -> String? {
        guard identifier.hasPrefix(identifierPrefix) else { return nil }
        let id = String(identifier.dropFirst(identifierPrefix.count))
        return id.isEmpty ? nil : id
    }

    /// `[{ id, at: "YYYY-MM-DD HH:mm", title, sub }]` from the page; entries that make no sense are left out.
    public static func list(from value: Any?) -> [TaskReminder] {
        guard let entries = value as? [[String: Any]] else { return [] }
        var seen = Set<String>()
        return Array(entries.compactMap(TaskReminder.init(entry:)).filter { seen.insert($0.taskID).inserted }.prefix(limit))
    }

    private init?(entry: [String: Any]) {
        guard let id = entry["id"] as? String, !id.isEmpty, id.count <= 128,
              let title = entry["title"] as? String, !title.isEmpty,
              let at = entry["at"] as? String,
              at.range(of: #"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$"#, options: .regularExpression) != nil else { return nil }
        let parts = at.split(whereSeparator: { "- :".contains($0) }).compactMap { Int($0) }
        guard parts.count == 5, (1...12).contains(parts[1]), (1...31).contains(parts[2]),
              (0...23).contains(parts[3]), (0...59).contains(parts[4]) else { return nil }
        taskID = id
        year = parts[0]
        month = parts[1]
        day = parts[2]
        hour = parts[3]
        minute = parts[4]
        self.title = String(title.prefix(300))
        body = String((entry["sub"] as? String ?? "").prefix(300))
    }
}
