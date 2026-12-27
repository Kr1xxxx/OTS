import Foundation

/// One thing the page asks macOS to announce at a set time: a timed task ("taskReminders" message, `syncTaskReminders()`
/// in the page) or the brief of one morning ("dailyBriefs" message, `syncDailyBriefs()`).
public struct TaskReminder: Equatable, Sendable {
    /// The raw value starts the notification identifier, so a new list of one kind never touches the other kind.
    public enum Kind: String, CaseIterable, Sendable {
        case task = "my-task-"
        case brief = "daily-brief-"

        /// macOS keeps at most 64 pending notifications per app: a week of briefs has its own places beside the tasks.
        public var limit: Int { self == .task ? 57 : 7 }
    }

    public let kind: Kind
    /// The task's id, or the day of the brief.
    public let id: String
    /// Wall-clock time without a time zone, like the task itself: 15:00 stays 15:00 wherever the Mac is.
    public let year, month, day, hour, minute: Int
    public let title: String
    public let body: String

    public var identifier: String { kind.rawValue + id }
    public var dateComponents: DateComponents {
        DateComponents(year: year, month: month, day: day, hour: hour, minute: minute)
    }

    /// What a notification belongs to, nil when the page did not ask for it.
    public static func target(fromIdentifier identifier: String) -> (kind: Kind, id: String)? {
        guard let kind = Kind.allCases.first(where: { identifier.hasPrefix($0.rawValue) }) else { return nil }
        let id = String(identifier.dropFirst(kind.rawValue.count))
        return id.isEmpty ? nil : (kind, id)
    }

    /// `[{ id, at: "YYYY-MM-DD HH:mm", title, sub }]` from the page; entries that make no sense are left out.
    public static func list(from value: Any?, kind: Kind = .task) -> [TaskReminder] {
        guard let entries = value as? [[String: Any]] else { return [] }
        var seen = Set<String>()
        return Array(entries.compactMap { TaskReminder(entry: $0, kind: kind) }.filter { seen.insert($0.id).inserted }.prefix(kind.limit))
    }

    private init?(entry: [String: Any], kind: Kind) {
        guard let id = entry["id"] as? String, !id.isEmpty, id.count <= 128,
              let title = entry["title"] as? String, !title.isEmpty,
              let at = entry["at"] as? String,
              at.range(of: #"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$"#, options: .regularExpression) != nil else { return nil }
        let parts = at.split(whereSeparator: { "- :".contains($0) }).compactMap { Int($0) }
        guard parts.count == 5, (1...12).contains(parts[1]), (1...31).contains(parts[2]),
              (0...23).contains(parts[3]), (0...59).contains(parts[4]) else { return nil }
        self.kind = kind
        self.id = id
        year = parts[0]
        month = parts[1]
        day = parts[2]
        hour = parts[3]
        minute = parts[4]
        self.title = String(title.prefix(300))
        body = String((entry["sub"] as? String ?? "").prefix(300))
    }
}
