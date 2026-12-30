import Cocoa
import TradeOrderSystemCore

/// The small box the global hot key brings up: one line, Return saves it as a task, and the app in front stays in front
/// (a non-activating panel). The page reads the line (`myTaskParseQuick`) and saves it; this class only asks.
@MainActor
final class QuickTaskPanel: NSObject, NSTextFieldDelegate, NSWindowDelegate {
    typealias Ask = (_ text: String, _ answer: @escaping @MainActor (PageAnswer) -> Void) -> Void

    private final class KeyPanel: NSPanel {
        // A borderless panel refuses the keyboard unless it says otherwise.
        override var canBecomeKey: Bool { true }
    }

    private static let size = NSSize(width: 560, height: 96)

    private let read: Ask
    private let save: Ask
    private let panel: KeyPanel
    private let field = NSTextField()
    private let chips = NSStackView()
    private let message = NSTextField(labelWithString: "")
    private var saving = false
    /// Counts what was typed: an answer about an older line is dropped.
    private var typed = 0
    private var closing: DispatchWorkItem?

    /// `read` says what the page makes of a line, `save` stores it.
    init(read: @escaping Ask, save: @escaping Ask) {
        self.read = read
        self.save = save
        panel = KeyPanel(contentRect: NSRect(origin: .zero, size: Self.size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        super.init()
        panel.title = "记一条任务"
        panel.level = .floating
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .transient]
        // A panel hides with its app by default, and here the app is nearly always in the back.
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.animationBehavior = .utilityWindow
        panel.delegate = self
        panel.contentView = makeContent()
    }

    /// Pressing the keys again puts it away. What was typed stays until it is saved or Esc is pressed.
    func toggle() {
        if panel.isVisible, closing == nil { return panel.orderOut(nil) }
        closing?.cancel()
        closing = nil
        show("")
        let screen = NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main
        if let area = screen?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: area.midX - Self.size.width / 2, y: area.minY + area.height * 0.62))
        }
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(field)
        field.currentEditor()?.selectedRange = NSRange(location: field.stringValue.utf16.count, length: 0)
        // The day may have changed since the line was typed.
        readLine()
    }

    private func makeContent() -> NSView {
        let background = NSVisualEffectView(frame: NSRect(origin: .zero, size: Self.size))
        background.material = .popover
        background.blendingMode = .behindWindow
        background.state = .active
        let radius: CGFloat = 18
        let mask = NSImage(size: NSSize(width: radius * 2 + 1, height: radius * 2 + 1), flipped: false) { @Sendable rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
            return true
        }
        mask.capInsets = NSEdgeInsets(top: radius, left: radius, bottom: radius, right: radius)
        mask.resizingMode = .stretch
        background.maskImage = mask

        let icon = NSImageView(image: NSApp.applicationIconImage)
        icon.imageScaling = .scaleProportionallyUpOrDown
        field.font = .systemFont(ofSize: 19, weight: .medium)
        field.placeholderAttributedString = NSAttributedString(string: "记一条任务，比如：明天下午 3 点 寄样品 !高", attributes: [
            .font: NSFont.systemFont(ofSize: 17), .foregroundColor: NSColor.placeholderTextColor
        ])
        field.isBordered = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.usesSingleLineMode = true
        field.lineBreakMode = .byTruncatingTail
        field.cell?.isScrollable = true
        field.delegate = self
        field.setAccessibilityLabel("记一条任务")
        chips.orientation = .horizontal
        chips.spacing = 6
        message.font = .systemFont(ofSize: 12.5)
        message.lineBreakMode = .byTruncatingTail
        message.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let hint = NSTextField(labelWithString: "↵ 记下    esc 关")
        hint.font = .systemFont(ofSize: 12)
        hint.textColor = .secondaryLabelColor
        hint.setContentCompressionResistancePriority(.required, for: .horizontal)

        for view in [icon, field, chips, message, hint] {
            view.translatesAutoresizingMaskIntoConstraints = false
            background.addSubview(view)
        }
        NSLayoutConstraint.activate([
            icon.leadingAnchor.constraint(equalTo: background.leadingAnchor, constant: 16),
            icon.topAnchor.constraint(equalTo: background.topAnchor, constant: 15),
            icon.widthAnchor.constraint(equalToConstant: 30),
            icon.heightAnchor.constraint(equalToConstant: 30),
            field.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 10),
            field.trailingAnchor.constraint(equalTo: background.trailingAnchor, constant: -18),
            field.centerYAnchor.constraint(equalTo: icon.centerYAnchor),
            chips.leadingAnchor.constraint(equalTo: field.leadingAnchor, constant: 2),
            chips.centerYAnchor.constraint(equalTo: background.bottomAnchor, constant: -26),
            chips.trailingAnchor.constraint(lessThanOrEqualTo: hint.leadingAnchor, constant: -12),
            message.leadingAnchor.constraint(equalTo: chips.leadingAnchor),
            message.centerYAnchor.constraint(equalTo: chips.centerYAnchor),
            message.trailingAnchor.constraint(lessThanOrEqualTo: hint.leadingAnchor, constant: -12),
            hint.trailingAnchor.constraint(equalTo: background.trailingAnchor, constant: -18),
            hint.centerYAnchor.constraint(equalTo: chips.centerYAnchor)
        ])
        return background
    }

    /// The second line: what was recognised, or one sentence in its place.
    private func show(_ text: String, chips found: [PageAnswer.Chip] = [], failed: Bool = false) {
        message.stringValue = text
        message.toolTip = text
        message.textColor = failed ? .systemRed : .secondaryLabelColor
        chips.isHidden = !text.isEmpty
        chips.arrangedSubviews.forEach { $0.removeFromSuperview() }
        found.forEach { chips.addArrangedSubview(ChipView($0)) }
    }

    private func readLine() {
        typed += 1
        let now = typed
        guard !field.stringValue.trimmingCharacters(in: .whitespaces).isEmpty else { return show("") }
        read(field.stringValue) { [weak self] answer in
            guard let self, self.typed == now, !self.saving else { return }
            self.show(answer.ok ? "" : answer.text, chips: answer.chips, failed: !answer.ok)
        }
    }

    private func saveLine() {
        let text = field.stringValue
        guard !saving, !text.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        saving = true
        save(text) { [weak self] answer in
            guard let self else { return }
            self.saving = false
            self.show(answer.text, failed: !answer.ok)
            NSAccessibility.post(element: self.panel, notification: .announcementRequested, userInfo: [
                .announcement: answer.text, .priority: NSAccessibilityPriorityLevel.high.rawValue
            ])
            // Not saved: the line stays for another try.
            guard answer.ok else { return }
            self.typed += 1
            if self.field.stringValue == text { self.field.stringValue = "" }
            let close = DispatchWorkItem { [weak self] in
                self?.closing = nil
                self?.panel.orderOut(nil)
            }
            self.closing = close
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.1, execute: close)
        }
    }

    // MARK: NSTextFieldDelegate

    func controlTextDidChange(_ notification: Notification) {
        // Typing on right after a save: the next task goes into the same box.
        closing?.cancel()
        closing = nil
        readLine()
    }

    /// Return and Esc arrive here only when the input method does not want them.
    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        switch selector {
        case #selector(NSResponder.insertNewline(_:)):
            saveLine()
        case #selector(NSResponder.cancelOperation(_:)):
            field.stringValue = ""
            panel.orderOut(nil)
        default:
            return false
        }
        return true
    }

    // MARK: NSWindowDelegate

    /// A click anywhere else puts it away, like Spotlight.
    func windowDidResignKey(_ notification: Notification) {
        panel.orderOut(nil)
    }
}

/// 「明天 15:00」, 「高」: one thing the page recognised in the line.
private final class ChipView: NSView {
    private let color: NSColor

    init(_ chip: PageAnswer.Chip) {
        color = chip.alert ? .systemRed : .controlAccentColor
        super.init(frame: .zero)
        let label = NSTextField(labelWithString: chip.text)
        label.font = .systemFont(ofSize: 12, weight: .semibold)
        label.textColor = color
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 3),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -3)
        ])
    }

    required init?(coder: NSCoder) { nil }

    override func draw(_ dirtyRect: NSRect) {
        color.withAlphaComponent(0.16).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
    }
}
