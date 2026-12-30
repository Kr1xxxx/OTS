import Carbon.HIToolbox
import Cocoa
import TradeOrderSystemCore

/// One key combination that works while any app is in front. Carbon's hot keys are the way to get exactly one
/// combination without the Accessibility permission a keyboard monitor would need.
@MainActor
final class GlobalHotKey {
    private let pressed: () -> Void
    private var key: HotKey?
    private var registration: EventHotKeyRef?
    private var handler: EventHandlerRef?

    /// Lives as long as the app: the event handler keeps a plain pointer to it.
    init(pressed: @escaping () -> Void) {
        self.pressed = pressed
    }

    /// Nil turns it off. False when macOS refuses the combination, which leaves none registered.
    func set(_ newKey: HotKey?) -> Bool {
        if newKey == key, newKey == nil || registration != nil { return true }
        if let registration { UnregisterEventHotKey(registration) }
        registration = nil
        key = newKey
        guard let newKey else { return true }
        if handler == nil {
            var event = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
            InstallEventHandler(GetApplicationEventTarget(), hotKeyPressed, 1, &event, Unmanaged.passUnretained(self).toOpaque(), &handler)
        }
        // 'OTSK': only this app sees it.
        let identifier = EventHotKeyID(signature: 0x4F54_534B, id: 1)
        let status = RegisterEventHotKey(newKey.keyCode, newKey.modifiers, identifier, GetApplicationEventTarget(), 0, &registration)
        return status == noErr && registration != nil
    }

    fileprivate func fire() { pressed() }
}

/// Handed over to the main thread like every call from the system, although Carbon is already there.
private func hotKeyPressed(_ next: EventHandlerCallRef?, _ event: EventRef?, _ context: UnsafeMutableRawPointer?) -> OSStatus {
    guard let context else { return OSStatus(eventNotHandledErr) }
    let address = UInt(bitPattern: context)
    DispatchQueue.main.async {
        guard let pointer = UnsafeRawPointer(bitPattern: address) else { return }
        Unmanaged<GlobalHotKey>.fromOpaque(pointer).takeUnretainedValue().fire()
    }
    return noErr
}
