import Cocoa
import TradeOrderSystemCore

/// The icon at the right end of the menu bar with the number of today's tasks, and the menu under it: today's tasks (the
/// circle ticks one off, the text opens it), the money to collect, and the way back to the window. A menu and not a
/// popover: macOS then closes it, places it and gives it the keyboard like every other one up there.
@MainActor
final class MenuBarItem: NSObject, NSMenuDelegate {
    struct Actions {
        /// The menu is about to open: the page itself looks at the time once a minute.
        var refresh: () -> Void
        /// Ticks a task off, or takes the tick back.
        var finish: (_ id: String, _ done: Bool, _ answer: @escaping @MainActor (PageAnswer) -> Void) -> Void
        /// Empty id: the tasks page.
        var openTask: (String) -> Void
        /// Empty id: the dashboard.
        var openOrder: (String) -> Void
        var newTask: () -> Void
        var openWindow: () -> Void
    }

    private let actions: Actions
    private var item: NSStatusItem?
    private let menu = NSMenu()
    private var content = MenuBarContent()
    private var isOpen = false
    /// Something was ticked while the menu is open: the rows stay where they are until it closes, so a wrong tick can be
    /// taken back and nothing moves under the pointer.
    private var ticked = false

    init(actions: Actions) {
        self.actions = actions
        super.init()
        menu.delegate = self
        menu.autoenablesItems = false
    }

    func update(_ content: MenuBarContent) {
        self.content = content
        guard content.icon else {
            if let item { NSStatusBar.system.removeStatusItem(item) }
            item = nil
            return
        }
        if item == nil {
            let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            item.button?.image = Self.icon
            item.button?.imagePosition = .imageLeading
            item.button?.font = .monospacedDigitSystemFont(ofSize: 0, weight: .medium)
            item.menu = menu
            self.item = item
        }
        item?.button?.title = content.count > 0 ? " \(content.count)" : ""
        item?.button?.setAccessibilityLabel(content.count > 0 ? "OTS，今天和逾期的任务 \(content.count) 条" : "OTS")
        if isOpen && !ticked { rebuild() }
    }

    // MARK: NSMenuDelegate

    func menuNeedsUpdate(_ menu: NSMenu) {
        guard !isOpen else { return }
        rebuild()
    }

    func menuWillOpen(_ menu: NSMenu) {
        isOpen = true
        ticked = false
        actions.refresh()
    }

    func menuDidClose(_ menu: NSMenu) { isOpen = false }

    private func rebuild() {
        menu.removeAllItems()
        if content.note.isEmpty {
            add(MenuRow(head: "任务", trailing: content.tasksHead))
            for task in content.tasks { add(taskRow(task)) }
            if content.moreTasks > 0 {
                add(MenuRow(text: "还有 \(content.moreTasks) 条", quiet: true) { [actions] in actions.openTask("") })
            }
            if !content.dueHead.isEmpty {
                menu.addItem(.separator())
                add(MenuRow(head: "要收的钱", trailing: content.dueHead))
                for due in content.due {
                    add(MenuRow(text: due.name, trailing: due.amount, trailingColor: .labelColor) { [actions] in actions.openOrder(due.id) })
                }
                if content.moreDue > 0 {
                    add(MenuRow(text: "还有 \(content.moreDue) 笔", quiet: true) { [actions] in actions.openOrder("") })
                }
            }
            if !content.foot.isEmpty {
                menu.addItem(.separator())
                add(MenuRow(head: content.foot, trailing: ""))
            }
        } else {
            add(MenuRow(head: content.note, trailing: ""))
        }
        menu.addItem(.separator())
        let keys = content.hotKey.map { "    \($0.label)" } ?? ""
        addCommand("记一条任务…\(keys)", #selector(newTask))
        addCommand("打开 OTS", #selector(openWindow))
        addCommand("退出 OTS", #selector(quit))
    }

    private func add(_ row: MenuRow) {
        let item = NSMenuItem()
        item.view = row
        menu.addItem(item)
    }

    private func addCommand(_ title: String, _ action: Selector) {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        menu.addItem(item)
    }

    private func taskRow(_ task: MenuBarContent.Task) -> MenuRow {
        let row = MenuRow(text: task.title, trailing: task.when, trailingColor: task.late ? .systemRed : .secondaryLabelColor) { [actions] in actions.openTask(task.id) }
        row.addCheck(color: [.tertiaryLabelColor, .systemPurple, .systemOrange, .systemRed][task.priority]) { [weak self, weak row] done in
            guard let self else { return }
            self.ticked = true
            row?.setDone(done, trailing: done ? "再点一下撤销" : task.when)
            self.actions.finish(task.id, done) { answer in
                guard !answer.ok else { return }
                row?.setDone(!done, trailing: "没存进去")
                row?.toolTip = answer.text
            }
        }
        return row
    }

    @objc private func newTask() { actions.newTask() }
    @objc private func openWindow() { actions.openWindow() }
    @objc private func quit() { NSApp.terminate(nil) }

    /// The app icon's three loops as a template, so macOS paints it like the other icons in the menu bar. Drawn from the
    /// measures of AppIcon-1024.png, with lines and gaps wide enough for 18 points.
    static let icon: NSImage = {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { @Sendable _ in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            // The drawing is 752 × 720 around (511, 515) in the 1024 icon.
            context.scaleBy(x: 17 / 760, y: 17 / 760)
            context.translateBy(x: -511 + 402, y: -515 + 402)
            context.setLineWidth(72)
            context.setStrokeColor(NSColor.black.cgColor)
            func strand(_ center: CGPoint, _ radius: CGFloat, from: CGFloat, to: CGFloat, lineTo end: CGPoint) {
                context.addArc(center: center, radius: radius, startAngle: from * .pi / 180, endAngle: to * .pi / 180, clockwise: true)
                context.addLine(to: end)
                context.strokePath()
            }
            strand(CGPoint(x: 362, y: 391), 200, from: 296, to: 90, lineTo: CGPoint(x: 640, y: 591))
            strand(CGPoint(x: 660, y: 391), 200, from: 56, to: -150, lineTo: CGPoint(x: 346, y: 520))
            strand(CGPoint(x: 511, y: 647), 200, from: 176, to: -30, lineTo: CGPoint(x: 560, y: 310))
            return true
        }
        image.isTemplate = true
        return image
    }()
}

/// One line of the menu: an optional circle, a text and a word at the right end.
private final class MenuRow: NSView {
    private static let width: CGFloat = 330
    private static let edge: CGFloat = 14

    private let title: NSTextField
    private let trailing: NSTextField
    private let trailingColor: NSColor
    private let action: (() -> Void)?
    private var check: NSButton?
    private var checkColor = NSColor.labelColor
    private var toggled: ((Bool) -> Void)?
    private var isDone = false
    private var isHovered = false

    /// A heading or a remark: nothing to click.
    convenience init(head: String, trailing: String) {
        self.init(head, trailing, height: 24, action: nil)
        title.font = .systemFont(ofSize: 12, weight: .semibold)
        title.textColor = .secondaryLabelColor
        self.trailing.textColor = .labelColor
    }

    convenience init(text: String, trailing: String = "", trailingColor: NSColor = .secondaryLabelColor, quiet: Bool = false, action: @escaping () -> Void) {
        self.init(text, trailing, trailingColor: trailingColor, height: 28, action: action)
        if quiet { title.textColor = .secondaryLabelColor }
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel([text, trailing].filter { !$0.isEmpty }.joined(separator: "，"))
    }

    private init(_ text: String, _ end: String, trailingColor: NSColor = .labelColor, height: CGFloat, action: (() -> Void)?) {
        title = NSTextField(labelWithString: text)
        trailing = NSTextField(labelWithString: end)
        self.trailingColor = trailingColor
        self.action = action
        super.init(frame: NSRect(x: 0, y: 0, width: Self.width, height: height))
        autoresizingMask = .width
        title.font = .menuFont(ofSize: 0)
        title.lineBreakMode = .byTruncatingTail
        trailing.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        trailing.textColor = trailingColor
        addSubview(title)
        addSubview(trailing)
        toolTip = text
    }

    required init?(coder: NSCoder) { nil }

    func addCheck(color: NSColor, toggled: @escaping (Bool) -> Void) {
        checkColor = color
        self.toggled = toggled
        let button = NSButton(image: Self.circle(color, done: false), target: self, action: #selector(toggle))
        button.isBordered = false
        button.setAccessibilityLabel("做完：\(title.stringValue)")
        addSubview(button)
        check = button
    }

    func setDone(_ done: Bool, trailing text: String) {
        isDone = done
        check?.image = Self.circle(checkColor, done: done)
        check?.setAccessibilityLabel((done ? "放回去：" : "做完：") + title.stringValue)
        title.attributedStringValue = NSAttributedString(string: title.stringValue, attributes: [
            .font: NSFont.menuFont(ofSize: 0),
            .foregroundColor: done ? NSColor.tertiaryLabelColor : NSColor.labelColor,
            .strikethroughStyle: done ? NSUnderlineStyle.single.rawValue : 0
        ])
        trailing.stringValue = text
        trailing.textColor = done ? .secondaryLabelColor : trailingColor
        needsLayout = true
    }

    @objc private func toggle() { toggled?(!isDone) }

    override func layout() {
        super.layout()
        let middle = bounds.midY
        var left = Self.edge
        if let check {
            // As high as the row and wider than the circle: easy to hit.
            check.frame = NSRect(x: left - 8, y: 0, width: 34, height: bounds.height)
            left += 26
        }
        trailing.sizeToFit()
        let end = trailing.stringValue.isEmpty ? 0 : min(trailing.frame.width, bounds.width * 0.6)
        trailing.frame = NSRect(x: bounds.width - Self.edge - end, y: middle - trailing.frame.height / 2, width: end, height: trailing.frame.height)
        let height = title.intrinsicContentSize.height
        title.frame = NSRect(x: left - 2, y: middle - height / 2, width: bounds.width - Self.edge - left - (end > 0 ? end + 8 : 0), height: height)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        if action != nil { addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self)) }
    }

    override func mouseEntered(with event: NSEvent) { isHovered = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { isHovered = false; needsDisplay = true }

    override func draw(_ dirtyRect: NSRect) {
        guard isHovered else { return }
        NSColor.labelColor.withAlphaComponent(0.09).setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 5, dy: 1), xRadius: 5, yRadius: 5).fill()
    }

    override func mouseUp(with event: NSEvent) { choose() }
    override func accessibilityPerformPress() -> Bool { choose(); return action != nil }

    private func choose() {
        guard let action, !isDone else { return }
        enclosingMenuItem?.menu?.cancelTracking()
        // After the menu has let go of the mouse and the keyboard.
        DispatchQueue.main.async { action() }
    }

    private static func circle(_ color: NSColor, done: Bool) -> NSImage {
        NSImage(size: NSSize(width: 16, height: 16), flipped: false) { @Sendable rect in
            let ring = NSBezierPath(ovalIn: rect.insetBy(dx: 1, dy: 1))
            ring.lineWidth = 1.6
            color.setStroke()
            color.setFill()
            guard done else { ring.stroke(); return true }
            ring.fill()
            let tick = NSBezierPath()
            tick.move(to: NSPoint(x: 4.6, y: 8))
            tick.line(to: NSPoint(x: 7, y: 5.6))
            tick.line(to: NSPoint(x: 11.4, y: 10.4))
            tick.lineWidth = 1.7
            tick.lineCapStyle = .round
            tick.lineJoinStyle = .round
            NSColor.white.setStroke()
            tick.stroke()
            return true
        }
    }
}
