import Foundation

/// What the menu bar icon shows. The page works everything out and sends it after every change ("macBar" message,
/// `syncMacBar()` in the page); the Swift side only draws it. Entries that make no sense are left out.
public struct MenuBarContent: Equatable, Sendable {
    public struct Task: Equatable, Sendable {
        public let id, title: String
        /// 「15:00」, 「今天」 or 「逾期 2 天」.
        public let when: String
        public let late: Bool
        /// 0 none, 1 low, 2 medium, 3 high: the colour of the circle, as in the page.
        public let priority: Int
    }

    /// An order with money to collect.
    public struct Due: Equatable, Sendable {
        public let id, name, amount: String
    }

    /// Whether the icon is in the menu bar at all.
    public var icon = false
    /// Closing the window leaves the app running instead of quitting it.
    public var keepRunning = false
    public var hotKey: HotKey?
    /// Why there is nothing to list (not logged in, data not read yet); empty when the lists are good.
    public var note = ""
    /// Today's and overdue tasks, the number next to the icon.
    public var count = 0
    public var tasksHead = ""
    public var tasks: [Task] = []
    public var moreTasks = 0
    public var dueHead = ""
    public var due: [Due] = []
    public var moreDue = 0
    public var foot = ""

    public init() {}

    public init(message: Any?) {
        guard let body = message as? [String: Any] else { return }
        func text(_ value: Any?) -> String { String((value as? String ?? "").prefix(300)) }
        func number(_ value: Any?) -> Int { min(max((value as? NSNumber)?.intValue ?? 0, 0), 9999) }
        icon = body["icon"] as? Bool == true
        keepRunning = body["keepRunning"] as? Bool == true
        hotKey = HotKey(text(body["hotKey"]))
        note = text(body["note"])
        count = number(body["count"])
        tasksHead = text(body["tasksHead"])
        tasks = (body["tasks"] as? [[String: Any]] ?? []).prefix(12).compactMap { entry in
            let id = text(entry["id"]), title = text(entry["title"])
            guard !id.isEmpty, !title.isEmpty else { return nil }
            return Task(id: id, title: title, when: text(entry["when"]), late: entry["late"] as? Bool == true, priority: min(number(entry["priority"]), 3))
        }
        moreTasks = number(body["moreTasks"])
        dueHead = text(body["dueHead"])
        due = (body["due"] as? [[String: Any]] ?? []).prefix(12).compactMap { entry in
            let id = text(entry["id"]), name = text(entry["name"])
            guard !id.isEmpty, !name.isEmpty else { return nil }
            return Due(id: id, name: name, amount: text(entry["amount"]))
        }
        moreDue = number(body["moreDue"])
        foot = text(body["foot"])
    }
}

/// The keys that bring up the quick task box, written as in the page's setting: "alt+cmd+K", "shift+cmd+Space".
public struct HotKey: Equatable, Sendable {
    /// The virtual key code and the modifier bits as Carbon's `RegisterEventHotKey` takes them. The numbers are written
    /// out because this target does not import Carbon.
    public let keyCode, modifiers: UInt32
    /// 「⌥⌘K」, in the order macOS writes them.
    public let label: String

    private static let keys: [String: UInt32] = ["K": 40, "J": 38, "Space": 49]
    private static let masks: [(name: String, sign: String, bits: UInt32)] = [
        ("ctrl", "⌃", 0x1000), ("alt", "⌥", 0x0800), ("shift", "⇧", 0x0200), ("cmd", "⌘", 0x0100)
    ]

    /// Nil for no keys, for a key without a modifier and for anything not known here.
    public init?(_ text: String) {
        var parts = text.split(separator: "+").map(String.init)
        guard let key = parts.popLast(), let code = Self.keys[key], !parts.isEmpty,
              parts.allSatisfy({ part in Self.masks.contains { $0.name == part } }) else { return nil }
        let used = Self.masks.filter { parts.contains($0.name) }
        // Shift alone would take a character away from every other app.
        guard used.contains(where: { $0.name != "shift" }) else { return nil }
        keyCode = code
        modifiers = used.reduce(0) { $0 | $1.bits }
        label = used.map(\.sign).joined() + (key == "Space" ? "空格" : key)
    }
}

/// What the page answers when the quick task box or a tick in the menu asks it to do something: `{ ok, text, chips }`.
public struct PageAnswer: Equatable, Sendable {
    public struct Chip: Equatable, Sendable {
        public let text: String
        /// A high priority is drawn in red.
        public let alert: Bool
    }

    public var ok = false
    public var text = ""
    public var chips: [Chip] = []

    /// `missing` is said when the page gave no answer at all (it is still loading, or it has crashed).
    public init(_ value: Any?, missing: String) {
        guard let body = value as? [String: Any] else {
            text = missing
            return
        }
        ok = body["ok"] as? Bool == true
        text = String((body["text"] as? String ?? "").prefix(300))
        chips = (body["chips"] as? [[String: Any]] ?? []).prefix(6).compactMap { entry in
            guard let text = entry["text"] as? String, !text.isEmpty else { return nil }
            return Chip(text: String(text.prefix(40)), alert: entry["alert"] as? Bool == true)
        }
    }
}
