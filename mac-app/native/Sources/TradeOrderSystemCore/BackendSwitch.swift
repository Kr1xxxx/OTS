import Foundation

/// While the app carries two backends, this decides which one runs: `ots-server` (Rust), or the bundled Node with
/// server.js when the new one fails. What happened is kept in one small file in the data folder, so that a later
/// version can tell; the file and this type go when Node leaves the app.
public struct BackendSwitch: Codable, Equatable, Sendable {
    public struct Fallback: Codable, Equatable, Sendable {
        public let at: Date
        public let version: String
        public let reason: String
    }

    public static let fileName = "backend-switch.json"
    private static let kept = 20

    /// The backup Node made before the Rust backend opened this data for the first time.
    public private(set) var backup: String?
    /// The app version whose Rust backend failed here. It is not started again; the next version gets a new chance.
    public private(set) var failedVersion: String?
    public private(set) var fallbacks: [Fallback] = []

    public init() {}

    /// A file that is missing or cannot be read counts as none: at worst one more backup is made.
    public init(file: URL) {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        guard let data = try? Data(contentsOf: file), let read = try? decoder.decode(Self.self, from: data) else { return }
        self = read
    }

    public func write(to file: URL) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        try encoder.encode(self).write(to: file, options: .atomic)
    }

    public func mayRunRust(version: String) -> Bool { failedVersion != version }

    public mutating func backupMade(_ name: String) { backup = name }

    /// `final`: this version's Rust backend is not tried again. A backup that could not be made is no fault of it; it is
    /// tried at every start, and noted once. `output`: what the program wrote; a panic is in the last lines.
    public mutating func fellBack(version: String, reason: String, output: String = "", final: Bool, at date: Date = Date()) {
        if final { failedVersion = version } else if fallbacks.last?.version == version { return }
        let why = [String(reason.prefix(200)), String(output.suffix(450))].filter { !$0.isEmpty }.joined(separator: "\n")
        fallbacks = (fallbacks + [Fallback(at: date, version: version, reason: why)]).suffix(Self.kept)
    }

    /// Whether the end of a running Rust backend is its own fault. It ends with 0 when it was asked to (SIGTERM, also at
    /// the logout), and a program that somebody else stopped is only started again, like Node always was.
    public static func failed(status: Int32, signalled: Bool) -> Bool {
        signalled ? ![SIGTERM, SIGINT, SIGKILL].contains(status) : status != 0
    }
}
