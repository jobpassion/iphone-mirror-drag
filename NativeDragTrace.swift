import AppKit
import ApplicationServices

// Created by jeffery on 2026/11/26.
// Passive diagnostics only: never replace, suppress, or post input events.
let path = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "native-drag.tsv")
FileManager.default.createFile(atPath: path.path, contents: Data("time_ns\ttype\tx\ty\tdelta_x\tdelta_y\tphysical_left\tsource_pid\ttarget_pid\n".utf8))
let output = try FileHandle(forWritingTo: path)
try output.seekToEnd()
var capturing = false
var rows = ""
var count = 0
var port: CFMachPort?
let types: [CGEventType] = [.leftMouseDown, .leftMouseDragged, .leftMouseUp, .scrollWheel]
let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .tailAppendEventTap,
                        options: .listenOnly, eventsOfInterest: mask,
                        callback: { _, type, event, _ in
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let port { CGEvent.tapEnable(tap: port, enable: true) }
        return Unmanaged.passUnretained(event)
    }
    if type == .leftMouseDown {
        capturing = NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.ScreenContinuity"
    }
    let scrollInMirror = type == .scrollWheel && NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.ScreenContinuity"
    if capturing || scrollInMirror {
        let p = event.location
        let physical = CGEventSource.buttonState(.combinedSessionState, button: .left) ? 1 : 0
        rows += "\(event.timestamp)\t\(type.rawValue)\t\(p.x)\t\(p.y)\t\(event.getIntegerValueField(.mouseEventDeltaX))\t\(event.getIntegerValueField(.mouseEventDeltaY))\t\(physical)\t\(event.getIntegerValueField(.eventSourceUnixProcessID))\t\(event.getIntegerValueField(.eventTargetUnixProcessID))\n"
        count += 1
        if type == .leftMouseUp || count >= 256 || scrollInMirror {
            output.write(Data(rows.utf8)); rows = ""; count = 0
        }
    }
    if type == .leftMouseUp { capturing = false }
    return Unmanaged.passUnretained(event)
}, userInfo: nil)
guard let port else { fputs("Cannot start passive trace: check Accessibility/Input Monitoring permission.\n", stderr); exit(2) }
CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0), .commonModes)
CGEvent.tapEnable(tap: port, enable: true)
print("Passive native drag trace active for 120 seconds: \(path.path)")
let timer = Timer(timeInterval: 120, repeats: false) { _ in CFRunLoopStop(CFRunLoopGetMain()) }
RunLoop.main.add(timer, forMode: .common)
CFRunLoopRun()
if !rows.isEmpty { output.write(Data(rows.utf8)) }
try output.close()
