import AppKit
import ApplicationServices

// Created by jeffery on 2026/11/26.
// Compatibility adapter: drag -> scroll, not a digitizer/touch injector.
struct Gesture {
    var start: CGPoint?
    var previous = CGPoint.zero
    var scrolling = false
    mutating func begin(_ p: CGPoint) { start = p; previous = p; scrolling = false }
    mutating func move(_ p: CGPoint) -> CGPoint? {
        guard let s = start else { return nil }
        if !scrolling && hypot(p.x - s.x, p.y - s.y) < 6 { return nil }
        scrolling = true
        let delta = CGPoint(x: p.x - previous.x, y: p.y - previous.y)
        previous = p
        return delta
    }
    mutating func reset() { start = nil; scrolling = false }
}

let marker: Int64 = 0x4D49525244524147
var gesture = Gesture()
var targetPID: pid_t = 0
var tap: CFMachPort?
let checkOnly = CommandLine.arguments.contains("--check")

if CommandLine.arguments.contains("--self-test") {
    var g = Gesture()
    g.begin(.zero)
    precondition(g.move(CGPoint(x: 3, y: 3)) == nil)
    precondition(!g.scrolling)
    precondition(g.move(CGPoint(x: 0, y: 12)) == CGPoint(x: 0, y: 12))
    precondition(g.move(CGPoint(x: 8, y: 20)) == CGPoint(x: 8, y: 8))
    g.reset()
    precondition(g.move(.zero) == nil)
    print("PASS: click threshold, initial delta, two-axis motion, reset")
    exit(0)
}

func eligible(_ p: CGPoint) -> pid_t? {
    guard let app = NSWorkspace.shared.frontmostApplication,
          app.bundleIdentifier == "com.apple.ScreenContinuity",
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    for window in windows {
        guard (window[kCGWindowOwnerPID as String] as? Int32) == app.processIdentifier,
              (window[kCGWindowLayer as String] as? Int) == 0,
              let bounds = window[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds),
              frame.width > 180, frame.height > 300 else { continue }
        // Leave the title bar and bottom system gestures to the original app.
        let content = CGRect(x: frame.minX + 12, y: frame.minY + 48,
                             width: frame.width - 24, height: frame.height - 88)
        if content.contains(p) { return app.processIdentifier }
    }
    return nil
}

let trusted = AXIsProcessTrusted()
print("Accessibility permission: \(trusted ? "granted" : "required")")
if checkOnly { exit(trusted ? 0 : 2) }
guard trusted else {
    fputs("Enable this executable in System Settings > Privacy & Security > Accessibility, then launch again.\n", stderr)
    exit(2)
}

let mask = [CGEventType.leftMouseDown, .leftMouseDragged, .leftMouseUp]
    .reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                       options: .defaultTap, eventsOfInterest: mask,
                       callback: { _, type, event, _ in
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        gesture.reset()
        if let port = tap { CGEvent.tapEnable(tap: port, enable: true) }
        return Unmanaged.passUnretained(event)
    }
    if event.getIntegerValueField(.eventSourceUserData) == marker {
        return Unmanaged.passUnretained(event)
    }
    switch type {
    case .leftMouseDown:
        guard let pid = eligible(event.location) else { return Unmanaged.passUnretained(event) }
        targetPID = pid
        gesture.begin(event.location)
        // Never buffer or replay clicks: preserve WindowServer's native route.
        return Unmanaged.passUnretained(event)
    case .leftMouseDragged:
        guard gesture.start != nil else { return Unmanaged.passUnretained(event) }
        if let delta = gesture.move(event.location),
           NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID,
           let scroll = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                                wheel1: Int32(delta.y.rounded()), wheel2: Int32(delta.x.rounded()), wheel3: 0) {
            scroll.location = event.location
            scroll.flags = event.flags
            scroll.setIntegerValueField(.eventSourceUserData, value: marker)
            return Unmanaged.passRetained(scroll)
        }
        return Unmanaged.passUnretained(event)
    case .leftMouseUp:
        guard gesture.start != nil else { return Unmanaged.passUnretained(event) }
        gesture.reset()
        return Unmanaged.passUnretained(event)
    default: return Unmanaged.passUnretained(event)
    }
}, userInfo: nil)
guard let tap else { fputs("Cannot create event tap. Check Accessibility permission.\n", stderr); exit(3) }
let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
CGEvent.tapEnable(tap: tap, enable: true)
print("Active for iPhone Mirroring only. Stop this process to restore native behavior.")
CFRunLoopRun()
