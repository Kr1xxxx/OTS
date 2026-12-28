import Foundation
import TradeOrderSystemCore

private struct VerificationFailure: Error, CustomStringConvertible {
    let description: String
}

private func verify(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    guard condition() else { throw VerificationFailure(description: message) }
}

do {
    let identity = LocalServiceIdentity.random()
    try verify((49_152...65_535).contains(identity.port), "identity port is outside the ephemeral range")
    try verify(identity.apiToken.count == 64, "API token does not have 256 bits of UUID entropy")
    try verify(identity.instanceNonce.count == 32, "instance nonce does not have 128 bits of UUID entropy")
    try verify(identity.apiToken != identity.instanceNonce, "API token and instance nonce must differ")
    try verify(identity.apiToken.allSatisfy(\.isHexDigit), "API token is not hexadecimal")
    try verify(identity.instanceNonce.allSatisfy(\.isHexDigit), "instance nonce is not hexadecimal")

    let reused = LocalServiceIdentity.random(preferredPort: 51_234)
    try verify(reused.port == 51_234, "preferred port from the last launch was not reused")
    try verify(reused.apiToken.count == 64 && reused.apiToken != identity.apiToken, "reused port must still get a fresh API token")
    try verify(reused.instanceNonce != identity.instanceNonce, "reused port must still get a fresh instance nonce")
    for invalid in [nil, 80, 47_828, 70_000] as [Int?] {
        try verify(LocalServiceIdentity.portRange.contains(LocalServiceIdentity.random(preferredPort: invalid).port), "invalid preferred port \(String(describing: invalid)) was used")
    }
    try verify(LocalServiceIdentity.random(preferredPort: 80).port != 80, "privileged preferred port was used")

    // Same vector as the server's HMAC (request-guard.js healthProof); computed with Node's crypto.
    let vectorToken = String(repeating: "0123456789abcdef", count: 4)
    let vectorNonce = String(repeating: "fedcba9876543210", count: 2)
    let vectorChallenge = "00112233445566778899aabbccddeeff"
    let vectorProof = "fff23382b697acf9f124080367d94a63638c2dc947d14d03ddc485d0e8d15c67"
    try verify(HealthProof.expected(apiToken: vectorToken, instanceNonce: vectorNonce, challenge: vectorChallenge) == vectorProof, "health proof does not match the server's HMAC")
    try verify(HealthProof.matches(vectorProof, apiToken: vectorToken, instanceNonce: vectorNonce, challenge: vectorChallenge), "matching health proof was rejected")
    try verify(!HealthProof.matches(vectorProof, apiToken: vectorToken, instanceNonce: vectorNonce, challenge: HealthProof.newChallenge()), "proof for another challenge was accepted")
    try verify(!HealthProof.matches(nil, apiToken: vectorToken, instanceNonce: vectorNonce, challenge: vectorChallenge), "missing proof was accepted")
    try verify(!HealthProof.matches(String(vectorProof.dropLast()), apiToken: vectorToken, instanceNonce: vectorNonce, challenge: vectorChallenge), "short proof was accepted")
    let challenge = HealthProof.newChallenge()
    try verify(challenge.count == 64 && challenge.allSatisfy(\.isHexDigit), "health challenge is not 64 hex characters")

    let policy = LocalOriginPolicy(port: 51_234)
    try verify(policy.contains(URL(string: "http://127.0.0.1:51234/trade-order-system.html")!), "exact local origin was rejected")
    try verify(!policy.contains(URL(string: "http://localhost:51234/trade-order-system.html")!), "localhost alias must not be trusted")
    try verify(!policy.contains(URL(string: "http://127.0.0.1:51235/trade-order-system.html")!), "wrong local port was trusted")
    try verify(!policy.contains(URL(string: "https://127.0.0.1:51234/trade-order-system.html")!), "wrong local scheme was trusted")
    try verify(!policy.contains(URL(string: "http://127.0.0.1.evil.test:51234/")!), "lookalike host was trusted")
    try verify(policy.mayOpenExternally(URL(string: "https://www.dhl.com/track")!), "HTTPS external URL was rejected")
    try verify(!policy.mayOpenExternally(URL(string: "http://www.dhl.com/track")!), "HTTP external URL was accepted")
    try verify(!policy.mayOpenExternally(URL(fileURLWithPath: "/tmp/order.json")), "file URL was accepted")
    try verify(!policy.mayOpenExternally(URL(string: "javascript:alert(1)")!), "JavaScript URL was accepted")

    try verify(AppVersion("v3.90")! > AppVersion("3.89")!, "3.90 must be newer than 3.89")
    try verify(AppVersion("3.100")! > AppVersion("3.99")!, "minor versions must compare numerically")
    try verify(AppVersion("3.89")! == AppVersion("3.89.0")!, "trailing zero must not count as newer")
    try verify(!(AppVersion("3.89")! > AppVersion("3.89")!), "same version must not be newer")
    try verify(AppVersion("3.89-beta") == nil, "suffixes must be rejected")
    try verify(AppVersion("") == nil && AppVersion("3..1") == nil, "malformed versions must be rejected")

    let updates = UpdatePolicy(owner: "Kr1xxxx", repository: "OTS")
    let goodURL = "https://github.com/Kr1xxxx/OTS/releases/download/v3.90/TradeOrderSystem-3.90-mac-arm64.zip"
    let digest = String(repeating: "ab", count: 32)
    let release: [String: Any] = [
        "tag_name": "v3.90",
        "assets": [
            ["name": "TradeOrderSystem-3.90-mac-x86_64.zip", "browser_download_url": goodURL.replacingOccurrences(of: "arm64", with: "x86_64")],
            ["name": "TradeOrderSystem-3.90-mac-arm64.zip", "browser_download_url": goodURL, "digest": "sha256:\(digest.uppercased())"]
        ]
    ]
    let selected = updates.selectAsset(fromRelease: release, architecture: "arm64")
    try verify(selected?.version == AppVersion("3.90"), "release version was not parsed")
    try verify(selected?.asset.downloadURL.absoluteString == goodURL, "wrong architecture asset was selected")
    try verify(selected?.asset.sha256 == digest, "GitHub digest was not normalized")
    try verify(updates.selectAsset(fromRelease: release, architecture: "ppc") == nil, "missing architecture must not fall back")
    var foreign = release
    foreign["assets"] = [["name": "TradeOrderSystem-3.90-mac-arm64.zip", "browser_download_url": "https://github.com/evil/OTS/releases/download/v3.90/TradeOrderSystem-3.90-mac-arm64.zip"]]
    try verify(updates.selectAsset(fromRelease: foreign, architecture: "arm64") == nil, "another repository's asset was trusted")
    try verify(!updates.isTrustedDownload(URL(string: "http://github.com/Kr1xxxx/OTS/releases/download/v1/a.zip")!), "plain HTTP download was trusted")
    let page = updates.releaseFromPage(URL(string: "https://github.com/Kr1xxxx/OTS/releases/tag/v3.102")!, architecture: "arm64")
    try verify(page?.version == AppVersion("3.102"), "release page tag was not parsed")
    try verify(page?.asset.downloadURL.absoluteString == "https://github.com/Kr1xxxx/OTS/releases/download/v3.102/TradeOrderSystem-3.102-mac-arm64.zip", "fallback asset URL is wrong")
    try verify(page?.asset.sha256 == nil, "fallback must use the .sha256 sidecar")
    try verify(updates.releaseFromPage(URL(string: "https://github.com/kr1xxxx/ots/releases/tag/v3.102")!, architecture: "arm64") != nil, "redirect casing must not matter")
    try verify(updates.releaseFromPage(URL(string: "https://github.com/Kr1xxxx/OTS/releases")!, architecture: "arm64") == nil, "page without a tag was accepted")
    try verify(updates.releaseFromPage(URL(string: "https://github.com/evil/OTS/releases/tag/v9.0")!, architecture: "arm64") == nil, "another repository's release page was trusted")
    try verify(updates.releaseFromPage(URL(string: "https://github.com/Kr1xxxx/OTS/releases/tag/nightly")!, architecture: "arm64") == nil, "non-version tag was accepted")
    let smallURL = "https://github.com/Kr1xxxx/OTS/releases/download/v3.90/TradeOrderSystem-3.90-mac-arm64-small.zip"
    var withSmall = release
    withSmall["assets"] = (release["assets"] as! [[String: Any]]) + [["name": "TradeOrderSystem-3.90-mac-arm64-small.zip", "browser_download_url": smallURL, "digest": "sha256:\(digest)"]]
    try verify(updates.selectSmallAsset(fromRelease: withSmall, architecture: "arm64")?.downloadURL.absoluteString == smallURL, "small update archive was not selected")
    try verify(updates.selectSmallAsset(fromRelease: withSmall, architecture: "arm64")?.sha256 == digest, "small archive digest was not read")
    try verify(updates.selectAsset(fromRelease: withSmall, architecture: "arm64")?.asset.downloadURL.absoluteString == goodURL, "full archive must stay the -arm64.zip, not the small one")
    try verify(updates.selectSmallAsset(fromRelease: release, architecture: "arm64") == nil, "release without a small archive must fall back to the full one")
    var foreignSmall = withSmall
    foreignSmall["assets"] = [["name": "TradeOrderSystem-3.90-mac-arm64-small.zip", "browser_download_url": "https://github.com/evil/OTS/releases/download/v3.90/TradeOrderSystem-3.90-mac-arm64-small.zip"]]
    try verify(updates.selectSmallAsset(fromRelease: foreignSmall, architecture: "arm64") == nil, "another repository's small archive was trusted")
    if let page {
        let pageSmall = updates.smallAsset(besides: page.asset, version: page.version, architecture: "arm64")
        try verify(pageSmall?.downloadURL.absoluteString == "https://github.com/Kr1xxxx/OTS/releases/download/v3.102/TradeOrderSystem-3.102-mac-arm64-small.zip", "fallback small archive URL is wrong")
        try verify(pageSmall?.sha256 == nil, "fallback small archive must use the .sha256 sidecar")
    }
    // Updaters up to V3.250 look for -lite.zip and would fail on this archive: it must not carry that name.
    try verify(!updates.smallAssetName(version: AppVersion("3.251")!, architecture: "arm64").contains("-lite"), "the small archive has the name older updaters look for")

    let runtimePath = "Contents/Resources/node-runtime"
    let iconPath = "Contents/Resources/AppIcon.icns"
    let carried = UpdatePolicy.carryOver(fromInfo: ["OTSCarryOver": [runtimePath: digest.uppercased(), iconPath: digest]])
    try verify(carried == [CarriedFile(path: iconPath, sha256: digest), CarriedFile(path: runtimePath, sha256: digest)], "the list of carried files was read wrong")
    try verify(UpdatePolicy.carryOver(fromInfo: nil) == nil && UpdatePolicy.carryOver(fromInfo: [:]) == nil, "a package without a list was accepted")
    try verify(UpdatePolicy.carryOver(fromInfo: ["OTSCarryOver": [String: String]()]) == nil, "an empty list was accepted")
    try verify(UpdatePolicy.carryOver(fromInfo: ["OTSCarryOver": [runtimePath]]) == nil, "a list without digests was accepted")
    try verify(UpdatePolicy.carryOver(fromInfo: ["OTSCarryOver": [runtimePath: digest, iconPath: "1234"]]) == nil, "a short digest was accepted")
    try verify(UpdatePolicy.carryOver(fromInfo: ["OTSCarryOver": [runtimePath: digest, iconPath: 7] as [String: Any]]) == nil, "a digest that is not text was accepted")
    for bad in ["", "Contents", "Contents/", "/Contents/Resources/a", "Resources/a", "contents/Resources/a", "../Contents/a", "Contents/../../a",
                "Contents/Resources/../../../a", "Contents/./a", "Contents//a", "Contents/Resources/", "Contents/Resources/..", "Contents/a\0b"] {
        try verify(!UpdatePolicy.isCarryOverPath(bad), "\(bad) was taken for a path inside the bundle")
        try verify(UpdatePolicy.carryOver(fromInfo: ["OTSCarryOver": [runtimePath: digest, bad: digest]]) == nil, "one bad path (\(bad)) must void the list")
    }
    try verify(UpdatePolicy.isCarryOverPath("Contents/Resources/a..b") && UpdatePolicy.isCarryOverPath("Contents/MacOS/ots-server"), "a plain name inside the bundle was refused")

    do {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent("ots-carry-\(UUID().uuidString)", isDirectory: true)
        defer { try? files.removeItem(at: root) }
        let bundle = root.appendingPathComponent("A.app", isDirectory: true)
        try files.createDirectory(at: bundle.appendingPathComponent("Contents/Resources"), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: root.appendingPathComponent("outside"))
        try Data("x".utf8).write(to: bundle.appendingPathComponent(runtimePath))
        try files.createSymbolicLink(atPath: bundle.appendingPathComponent(iconPath).path, withDestinationPath: root.appendingPathComponent("outside").path)
        try files.createSymbolicLink(atPath: bundle.appendingPathComponent("Contents/Linked").path, withDestinationPath: root.path)
        try files.createSymbolicLink(atPath: root.appendingPathComponent("B.app").path, withDestinationPath: bundle.path)
        try verify(UpdatePolicy.carriedFileURL(runtimePath, in: bundle)?.path == bundle.appendingPathComponent(runtimePath).path, "a plain file in the bundle was refused")
        try verify(UpdatePolicy.carriedFileURL("Contents/Resources/new", in: bundle) != nil, "a file that is still to be copied in was refused")
        try verify(UpdatePolicy.carriedFileURL(iconPath, in: bundle) == nil, "a symbolic link was followed out of the bundle")
        try verify(UpdatePolicy.carriedFileURL("Contents/Linked/outside", in: bundle) == nil, "a linked folder was followed out of the bundle")
        try verify(UpdatePolicy.carriedFileURL(runtimePath, in: root.appendingPathComponent("B.app")) == nil, "a linked bundle was accepted")
        try verify(UpdatePolicy.carriedFileURL("Contents/../outside", in: bundle) == nil, "a path out of the bundle was accepted")
    }
    try verify(UpdatePolicy.checkFailureMessage(status: 403).contains("限制"), "rate limit message missing")
    try verify(UpdatePolicy.sha256(fromDigest: "\(digest)  TradeOrderSystem.zip") == digest, "shasum line was not parsed")
    try verify(UpdatePolicy.sha256(fromDigest: "sha256:1234") == nil, "short digest was accepted")
    try verify(UpdatePolicy.installBlocker(bundlePath: "/Applications/TradeOrderSystem.app", parentWritable: true) == nil, "/Applications install was blocked")
    try verify(UpdatePolicy.installBlocker(bundlePath: "/private/var/folders/x/AppTranslocation/y/d/TradeOrderSystem.app", parentWritable: true) != nil, "translocated copy was not blocked")
    try verify(UpdatePolicy.installBlocker(bundlePath: "/Volumes/OTS/TradeOrderSystem.app", parentWritable: false) != nil, "DMG copy was not blocked")
    try verify(UpdatePolicy.notificationConfigBlocker(localConfigurationExists: true, incomingConfigurationVersion: 0) != nil, "update must not disconnect existing local Feishu configuration")
    try verify(UpdatePolicy.notificationConfigBlocker(localConfigurationExists: true, incomingConfigurationVersion: 1) == nil, "compatible update must retain normal installation")
    try verify(UpdatePolicy.notificationConfigBlocker(localConfigurationExists: false, incomingConfigurationVersion: 0) == nil, "unconfigured installation must not gain a notification update restriction")

    try verify(InstallerCleanup.version(ofInstaller: "TradeOrderSystem-3.204-mac-arm64.dmg").map { "\($0)" } == "3.204", "dmg name was not read")
    try verify(InstallerCleanup.version(ofInstaller: "TradeOrderSystem-3.99-mac-arm64-lite.zip.sha256") != nil, "lite checksum name was not read")
    try verify(InstallerCleanup.version(ofInstaller: "TradeOrderSystem-3.251-mac-arm64-small.zip") != nil, "small package name was not read")
    try verify(InstallerCleanup.version(ofInstaller: "TradeOrderSystem-3.98-mac-arm64 (1).dmg") != nil, "browser duplicate name was not read")
    for other in ["TradeOrderSystem.app", "TradeOrderSystem-3.98-mac-arm64.dmg.download", "MyTradeOrderSystem-3.98-mac-arm64.dmg", "TradeOrderSystem-notes.zip", "trade-order-data-20261120-101010.sqlite", "trade-order-data-20261120-101010-before-update.sqlite", "TradeOrderSystem-3.98-mac-arm64.zip.part", "TradeOrderSystem-3.98-mac-arm64", "TradeOrderSystem-3.98-mac-arm64.dmg.zip", "OTS-backup-3.98.zip", "TradeOrderSystem-3.98-win-x64.zip", "attachments"] {
        try verify(InstallerCleanup.version(ofInstaller: other) == nil, "\(other) was taken for an installer")
    }
    let downloads = [
        "TradeOrderSystem-3.89-mac-arm64.dmg", "TradeOrderSystem-3.100-mac-arm64.dmg",
        "TradeOrderSystem-3.150-mac-arm64.zip", "TradeOrderSystem-3.150-mac-arm64.zip.sha256",
        "TradeOrderSystem-3.201-mac-arm64.dmg", "TradeOrderSystem-3.203-mac-arm64.dmg",
        "TradeOrderSystem-3.204-mac-arm64.dmg", "TradeOrderSystem-3.204-mac-arm64 (1).dmg",
        "invoice.pdf"
    ]
    try verify(InstallerCleanup.namesToRemove(downloads, running: AppVersion("3.204")) == [
        "TradeOrderSystem-3.100-mac-arm64.dmg", "TradeOrderSystem-3.150-mac-arm64.zip",
        "TradeOrderSystem-3.150-mac-arm64.zip.sha256", "TradeOrderSystem-3.89-mac-arm64.dmg"
    ], "installers outside the newest 3 versions were not picked (3.100 must sort above 3.89)")
    try verify(InstallerCleanup.namesToRemove(downloads, running: AppVersion("3.150")).contains("TradeOrderSystem-3.150-mac-arm64.zip") == false, "the running version's installer was picked")
    try verify(InstallerCleanup.namesToRemove(Array(downloads.suffix(4)), running: nil).isEmpty, "three versions or fewer must all stay")

    // Timed tasks the page hands over for system notifications.
    let reminders = TaskReminder.list(from: [
        ["id": "a1", "at": "2026-12-25 15:00", "title": "到时间了：打电话", "sub": "今天 15:00 · 工作"],
        ["id": "a1", "at": "2026-12-26 15:00", "title": "same task again"],
        ["id": "b2", "at": "2026-12-25 25:00", "title": "no such hour"],
        ["id": "c3", "at": "明天", "title": "not a date"],
        ["id": "", "at": "2026-12-25 15:00", "title": "no id"],
        ["id": "d4", "at": "2027-01-01 00:05", "title": "no category"]
    ] as [[String: Any]])
    try verify(reminders.map(\.id) == ["a1", "d4"], "invalid or repeated reminders were kept")
    try verify(reminders[0].identifier == "my-task-a1" && reminders[0].body == "今天 15:00 · 工作", "reminder text or identifier is wrong")
    try verify(reminders[0].dateComponents == DateComponents(year: 2026, month: 12, day: 25, hour: 15, minute: 0), "reminder time is wrong")
    try verify(reminders[1].body.isEmpty && reminders[1].minute == 5, "a reminder without a second line was read wrong")
    let taskTarget = TaskReminder.target(fromIdentifier: "my-task-a1")
    try verify(taskTarget?.kind == .task && taskTarget?.id == "a1", "task id was not read back")
    try verify(TaskReminder.target(fromIdentifier: "other-a1") == nil, "a notification of something else was taken for a task")
    let many = (0..<80).map { ["id": "t\($0)", "at": "2026-12-25 15:00", "title": "t"] as [String: Any] }
    try verify(TaskReminder.list(from: many).count == TaskReminder.Kind.task.limit, "more reminders than macOS keeps")
    try verify(TaskReminder.list(from: nil).isEmpty, "a missing list must clear the schedule")

    // The brief of each morning: its own identifiers and its own places in the system's 64.
    let briefs = TaskReminder.list(from: (1...9).map {
        ["id": "2026-12-0\($0)", "at": "2026-12-0\($0) 09:00", "title": "今天：要收 1 笔 $200", "sub": "任务 2 条"] as [String: Any]
    }, kind: .brief)
    try verify(briefs.count == 7 && briefs[0].identifier == "daily-brief-2026-12-01" && briefs[0].hour == 9, "the briefs of the week were read wrong")
    let briefTarget = TaskReminder.target(fromIdentifier: briefs[0].identifier)
    try verify(briefTarget?.kind == .brief && briefTarget?.id == "2026-12-01", "a brief was not told from a task")
    try verify(TaskReminder.Kind.allCases.map(\.limit).reduce(0, +) <= 64, "tasks and briefs together are more than macOS keeps")

    // The menu bar icon: what the page sends, and the keys it may ask for.
    let bar = MenuBarContent(message: [
        "icon": true, "keepRunning": true, "hotKey": "alt+cmd+K", "count": 3, "tasksHead": "今天 2 条 · 逾期 1 条", "moreTasks": 0,
        "tasks": [
            ["id": "a1", "title": "发色卡", "when": "逾期 2 天", "late": true, "priority": 3],
            ["id": "b2", "title": "对交期", "when": "15:00", "late": false, "priority": 9],
            ["id": "", "title": "no id"], ["id": "c3", "title": ""]
        ],
        "dueHead": "1 笔", "due": [["id": "o1", "name": "Harbor Hair", "amount": "$2,575 USD"], ["id": "o2"]], "moreDue": -4
    ] as [String: Any])
    try verify(bar.icon && bar.keepRunning && bar.note.isEmpty && bar.count == 3, "the menu bar switches were read wrong")
    try verify(bar.tasks.map(\.id) == ["a1", "b2"] && bar.tasks[0].late && !bar.tasks[1].late && bar.tasks[1].priority == 3, "the menu's tasks were read wrong")
    try verify(bar.due == [MenuBarContent(message: ["due": [["id": "o1", "name": "Harbor Hair", "amount": "$2,575 USD"]]]).due[0]] && bar.moreDue == 0, "the money to collect was read wrong")
    try verify(MenuBarContent(message: "nonsense") == MenuBarContent() && !MenuBarContent().icon && !MenuBarContent().keepRunning, "without a message from the page nothing is shown and closing the window quits")
    try verify(bar.hotKey?.label == "⌥⌘K" && bar.hotKey?.keyCode == 40 && bar.hotKey?.modifiers == 0x0900, "the hot key was read wrong")
    try verify(HotKey("shift+cmd+Space")?.label == "⇧⌘空格" && HotKey("ctrl+cmd+K")?.modifiers == 0x1100 && HotKey("alt+Space")?.keyCode == 49, "a hot key from the settings is not known")
    for bad in ["", "K", "shift+K", "alt+cmd+Q", "cmd+", "hyper+K"] { try verify(HotKey(bad) == nil, "\(bad) was taken for a hot key") }
    try verify(PageAnswer(nil, missing: "没有回应") == PageAnswer(["ok": false, "text": "没有回应"], missing: ""), "no answer from the page must say so")
    let answer = PageAnswer(["ok": true, "text": "", "chips": [["text": "明天 15:00"], ["text": "优先级 高", "alert": true], ["text": ""]]] as [String: Any], missing: "")
    try verify(answer.ok && answer.chips.map(\.text) == ["明天 15:00", "优先级 高"] && answer.chips.map(\.alert) == [false, true], "what the page recognised was read wrong")

    // Which backend runs, and what is remembered of it.
    let switchFile = FileManager.default.temporaryDirectory.appendingPathComponent("ots-switch-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: switchFile) }
    var backends = BackendSwitch(file: switchFile)
    try verify(backends == BackendSwitch() && backends.backup == nil && backends.mayRunRust(version: "3.252"), "without a file the Rust backend must run, after a backup")
    backends.backupMade("a-before-rust.sqlite")
    backends.fellBack(version: "3.252", reason: "backup: disk full", final: false)
    try verify(backends.mayRunRust(version: "3.252"), "a backup that failed must be tried again, and then the Rust backend")
    backends.fellBack(version: "3.252", reason: "backup: disk full", final: false)
    try verify(backends.fallbacks.count == 1, "the same failed backup must not push the real faults out")
    backends.fellBack(version: "3.252", reason: "ended with 70", output: String(repeating: "x", count: 900) + "panicked at", final: true, at: Date(timeIntervalSince1970: 1_798_500_000))
    try backends.write(to: switchFile)
    let readBack = BackendSwitch(file: switchFile)
    try verify(!readBack.mayRunRust(version: "3.252") && readBack.mayRunRust(version: "3.253"), "a failed version must stay on Node, the next one must not")
    try verify(readBack.backup == "a-before-rust.sqlite" && readBack.fallbacks.count == 2 && readBack.fallbacks[1].reason.hasPrefix("ended with 70\n") && readBack.fallbacks[1].reason.hasSuffix("panicked at") && readBack.fallbacks[1].reason.count < 500, "what happened was not kept")
    let written = try String(contentsOf: switchFile, encoding: .utf8)
    try verify(written.contains("\"at\" : \"2026-12-28T"), "the time is not written as text")
    for _ in 0..<30 { backends.fellBack(version: "3.253", reason: "r", final: true) }
    try verify(backends.fallbacks.count == 20, "the file grows without end")
    try Data("[1]".utf8).write(to: switchFile)
    try verify(BackendSwitch(file: switchFile) == BackendSwitch(), "a file that cannot be read must count as none")
    try verify(!BackendSwitch.failed(status: 0, signalled: false) && !BackendSwitch.failed(status: SIGTERM, signalled: true) && !BackendSwitch.failed(status: SIGKILL, signalled: true), "ended by somebody else is not a fault")
    try verify(BackendSwitch.failed(status: 70, signalled: false) && BackendSwitch.failed(status: 1, signalled: false) && BackendSwitch.failed(status: SIGSEGV, signalled: true), "a crash must be a fault")

    print("Native runtime policy tests passed.")
} catch {
    FileHandle.standardError.write(Data("Native runtime policy test failed: \(error)\n".utf8))
    exit(1)
}
