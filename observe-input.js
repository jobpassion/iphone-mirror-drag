// Created by jeffery on 2026/11/26.
// Low-overhead pointer -> direct touch conversion in iPhone Mirroring.
let conversionReady = false;
let touchServiceReady = false;
const contacts = new Map();
const pendingSenders = new Map();

// Keep local event senderID=2 so ScreenContinuityUI's local service cache
// passes Report 09 straight to sendHIDReport without failing lookUpServiceInfo.
// Rewrite 2 -> remoteTouchServiceID at both outbound wire boundaries
// (HIDServiceProperties.encode and ContinuityMirroringSession.sendHIDReport)
// so remote HIDVirtualServicePool creates a fresh HIDVirtualService with
// primaryUsagePair=(13,4) -> dispatchPointerEvents=false.
const sourceVirtualServiceID = ptr(2);
const touchServiceID = ptr(2);
// Pick a fresh ID on each load so re-attaching never collides with an existing remote service.
const remoteTouchServiceID = ptr(0x200 + (Date.now() & 0x3fff));
const remoteTouchServiceU64 = uint64(remoteTouchServiceID.toString());
const sourceVirtualServiceU64 = uint64(2);
let nextIdentity = 0;

const native = (name, result, args) => new NativeFunction(Module.getGlobalExportByName(name), result, args);
const pointer = Module.getGlobalExportByName('IOHIDEventCreateRelativePointerEvent');
const eventTypeFn = native('IOHIDEventGetType', 'uint', ['pointer']);
const floatValueFn = native('IOHIDEventGetFloatValue', 'double', ['pointer', 'uint']);
const handFn = native('IOHIDEventCreateDigitizerEvent', 'pointer',
    ['pointer', 'uint64', 'uint', 'uint', 'uint', 'uint', 'uint', 'double', 'double', 'double', 'double', 'double', 'uint', 'uint', 'uint']);
const fingerFn = native('IOHIDEventCreateDigitizerFingerEvent', 'pointer',
    ['pointer', 'uint64', 'uint', 'uint', 'uint', 'double', 'double', 'double', 'double', 'double', 'uint', 'uint', 'uint']);
const appendFn = native('IOHIDEventAppendEvent', 'void', ['pointer', 'pointer', 'uint']);
const releaseFn = native('CFRelease', 'void', ['pointer']);
const setIntegerFn = native('IOHIDEventSetIntegerValue', 'void', ['pointer', 'uint', 'long']);
const setSenderFn = native('IOHIDEventSetSenderID', 'void', ['pointer', 'uint64']);
const swiftRetain = native('swift_retain', 'pointer', ['pointer']);

// Cache UniversalHIDKit address bounds once to avoid Process.findModuleByAddress on every event.
const uhk = Process.findModuleByName('UniversalHIDKit');
const uhkStart = uhk ? uhk.base : ptr(0);
const uhkEnd = uhk ? uhk.base.add(uhk.size) : ptr(0);

Interceptor.attach(pointer, {
    onEnter(args) {
        if (!conversionReady || !touchServiceReady) {
            this.convertible = false;
            return;
        }
        const ret = this.returnAddress.strip();
        this.convertible = uhk !== null && ret.compare(uhkStart) >= 0 && ret.compare(uhkEnd) < 0;
        if (!this.convertible) return;
        this.buttons = args[2].toUInt32();
        this.timestamp = uint64(args[1].toString());
        this.thread = Process.getCurrentThreadId();
    },
    onLeave(event) {
        if (!this.convertible || event.isNull()) return;
        const et = eventTypeFn(event);
        if (et !== 17) return;
        const previous = contacts.get(this.thread);
        const x = floatValueFn(event, 17 << 16);
        const y = floatValueFn(event, (17 << 16) + 1);
        const valid = Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1;
        const cancel = this.buttons > 1 || !valid;
        const down = this.buttons === 1 && !cancel;
        if (!previous && !down) return;

        const identity = previous ? previous.identity : (nextIdentity = nextIdentity % 254 + 1);
        const tx = valid ? x : previous.x;
        const ty = valid ? y : previous.y;
        const mask = 4 | ((!previous || !down) ? 3 : 0) | (!previous ? 32 : 0) | (cancel ? 128 : 0);

        const f = fingerFn(ptr(0), this.timestamp, 1, identity, mask, tx, ty, 0, down ? 1 : 0, 0, down ? 1 : 0, down ? 1 : 0, 0);
        if (f.isNull()) return;
        const h = handFn(ptr(0), this.timestamp, 3, 0, 0, mask, 0, tx, ty, 0, 0, 0, down ? 1 : 0, down ? 1 : 0, 0);
        if (h.isNull()) { releaseFn(f); return; }
        setIntegerFn(h, (11 << 16) + 22, 1);
        setSenderFn(h, sourceVirtualServiceU64);
        setSenderFn(f, sourceVirtualServiceU64);
        appendFn(h, f, 0);
        // Prevent unbounded growth if an event ever skips IOHIDEventSetSenderID.
        if (pendingSenders.size > 32) pendingSenders.clear();
        pendingSenders.set(h.toString(), f);
        releaseFn(f);

        const original = ptr(event.toString());
        event.replace(h);
        releaseFn(original);

        if (down) contacts.set(this.thread, { identity, x: tx, y: ty });
        else contacts.delete(this.thread);
    }
});

Interceptor.attach(Module.getGlobalExportByName('IOHIDEventSetSenderID'), {
    onEnter(args) {
        if (pendingSenders.size === 0) return;
        const key = args[0].toString();
        const child = pendingSenders.get(key);
        if (!child) return;
        pendingSenders.delete(key);
        // Map both physical and synthetic (sender=0) converted touch events to the virtual touch service.
        args[1] = touchServiceID;
        setSenderFn(child, sourceVirtualServiceU64);
    }
});

// Arm one-shot dedup bypass on ScreenContinuityUI so the next HID service update
// encodes and sends the fresh virtual touch service (0x202).
let resendArmed = true;
const ui = Process.findModuleByName('ScreenContinuityUI');
if (ui) {
    const dedupReturn = ui.base.add(0xe3fa0);
    Interceptor.attach(ui.base.add(0xe9530), {
        onEnter() { this.force = resendArmed && this.returnAddress.strip().equals(dedupReturn); },
        onLeave(result) {
            if (this.force) {
                resendArmed = false;
                result.replace(0);
                send({ kind: 'service-resend-dedup-bypassed' });
            }
        }
    });
}

// Fast-path rewrite at ContinuityMirroringSession.sendHIDReport:
// only rewrite 58-byte Report 09 with serviceID == 2 -> remoteTouchServiceID.
const ssk = Process.findModuleByName('ScreenSharingKit');
if (ssk) {
    const sendSym = ssk.enumerateExports().find(
        s => s.name.includes('ContinuityMirroringSession') && s.name.includes('sendHIDReport') && !s.name.endsWith('Tu') && !s.name.endsWith('Tq')
    );
    if (sendSym) {
        const expectedLenWord = uint64('0x3a00000000');
        Interceptor.attach(sendSym.address, {
            onEnter() {
                const ctx = this.context;
                // Check large Foundation.Data of length 58 (start=0, end=0x3a) first.
                if (!ctx.x1.equals(expectedLenWord)) return;
                if (ctx.x0.isNull()) return;
                const sidPtr = ctx.x0.add(16);
                if (!sidPtr.readU64().equals(sourceVirtualServiceU64)) return;
                // Verify first byte of Report payload is 0x09 (DigitizerReport).
                const rep = ctx.x2.and(ptr('0x0000ffffffffffff'));
                if (rep.isNull()) return;
                const base = rep.add(16).readPointer();
                if (!base.isNull() && base.readU8() === 0x09) {
                    sidPtr.writeU64(remoteTouchServiceU64);
                }
            }
        });
    }
}

const hid = Process.findModuleByName('UniversalHID');
if (hid) {
    const str = native('CFStringCreateWithCString', 'pointer', ['pointer', 'pointer', 'uint']);
    const get = native('CFDictionaryGetValue', 'pointer', ['pointer', 'pointer']);
    const put = native('CFDictionarySetValue', 'void', ['pointer', 'pointer', 'pointer']);
    const remove = native('CFDictionaryRemoveValue', 'void', ['pointer', 'pointer']);
    const number = native('CFNumberCreate', 'pointer', ['pointer', 'int', 'pointer']);
    const copy = native('CFDictionaryCreateMutableCopy', 'pointer', ['pointer', 'long', 'pointer']);
    const arrayCopy = native('CFArrayCreateMutableCopy', 'pointer', ['pointer', 'long', 'pointer']);
    const arrayInsert = native('CFArrayInsertValueAtIndex', 'void', ['pointer', 'long', 'pointer']);
    const dictionaryCreate = native('CFDictionaryCreateMutable', 'pointer', ['pointer', 'long', 'pointer', 'pointer']);

    const cfStr = s => str(ptr(0), Memory.allocUtf8String(s), 0x08000100);
    const deviceTypeHintKey = cfStr('DeviceTypeHint');
    const usagePairsKey = cfStr('DeviceUsagePairs');
    const props = [['PrimaryUsagePage', 13], ['PrimaryUsage', 4], ['DisplayIntegrated', 1]].map(([k, v]) => {
        const b = Memory.alloc(4); b.writeS32(v);
        return [cfStr(k), number(ptr(0), 3, b)];
    });
    const touchUsage = dictionaryCreate(
        ptr(0), 0,
        Module.getGlobalExportByName('kCFTypeDictionaryKeyCallBacks'),
        Module.getGlobalExportByName('kCFTypeDictionaryValueCallBacks')
    );
    for (const [k, v] of [['DeviceUsagePage', 13], ['DeviceUsage', 4]]) {
        const key = cfStr(k), b = Memory.alloc(4); b.writeS32(v);
        const num = number(ptr(0), 3, b);
        put(touchUsage, key, num);
        releaseFn(key);
        releaseFn(num);
    }

    const classify = hid.enumerateExports().find(s => s.name.includes('HIDServicePropertiesV10deviceType') && s.name.endsWith('Ovg'));
    const classifyProperties = new NativeFunction(classify.address, 'uint', ['pointer', 'pointer']);
    const encode = hid.enumerateExports().find(s => s.name.includes('HIDServicePropertiesV6encode2to') && s.name.endsWith('KF'));

    Interceptor.attach(encode.address, {
        onEnter(args) {
            if (!args[1].equals(sourceVirtualServiceID)) return;
            this.storage = copy(ptr(0), 0, args[2]);
            if (this.storage.isNull()) return;
            for (const [k, v] of props) put(this.storage, k, v);
            remove(this.storage, deviceTypeHintKey);
            const originalPairs = get(this.storage, usagePairsKey);
            if (!originalPairs.isNull()) {
                const pairs = arrayCopy(ptr(0), 0, originalPairs);
                if (!pairs.isNull()) {
                    arrayInsert(pairs, 0, touchUsage);
                    put(this.storage, usagePairsKey, pairs);
                    releaseFn(pairs);
                }
            }
            const deviceType = classifyProperties(remoteTouchServiceID, this.storage) & 255;
            if (deviceType !== 1) {
                send({ kind: 'touch-service-classification-rejected', deviceType });
                releaseFn(this.storage);
                this.storage = null;
                return;
            }
            args[1] = remoteTouchServiceID;
            args[2] = this.storage;
            send({ kind: 'touch-service-encode-entered', sourceSender: '0x2', sender: remoteTouchServiceID.toString(), deviceType });
        },
        onLeave() {
            if (this.storage && !this.storage.isNull()) {
                if (this.context.x21.isNull()) {
                    touchServiceReady = true;
                    send({ kind: 'touch-service-encoding-completed', sender: remoteTouchServiceID.toString() });
                } else {
                    send({ kind: 'touch-service-encoding-failed', error: this.context.x21.toString() });
                }
                releaseFn(this.storage);
            }
        }
    });
}

// PAC-safe (arm64e) circuit breaker for macOS 27.2 (26B123) Network.framework
// <-> rapportd RPNWNetworkAgent infinite path-update loop that bloats memory.
// Uses Interceptor.attach (no CModule / replaceFast) so arm64e PAC stays intact.
(function installNetworkPathGuard() {
    const nw = Process.findModuleByName('Network');
    if (!nw) return;

    let target = ptr(0);
    try {
        const sym = DebugSymbol.fromName('nw_endpoint_handler_received_path_update');
        if (sym && !sym.address.isNull()) target = sym.address;
    } catch (_err) {
        // Fallback to verified offset for Network.framework on macOS 27.2 (26B123).
    }
    if (target.isNull()) target = nw.base.add(0x5980a8);

    const WINDOW_MS = 1000;
    const COOLDOWN_MS = 3000;
    const MAX_PER_WINDOW = 8;
    const states = new Map();
    let totalDropped = 0;
    let totalTrips = 0;
    let lastReportTime = 0;

    Interceptor.attach(target, {
        onEnter(args) {
            const handler = args[0];
            const path = args[1];
            if (handler.isNull() || path.isNull()) return;

            const key = handler.toString();
            const now = Date.now();
            let st = states.get(key);

            if (!st) {
                if (states.size >= 64) states.clear();
                states.set(key, { windowStart: now, cooldownUntil: 0, count: 1, lastPath: path });
                return;
            }

            if (now < st.cooldownUntil) {
                // Substituting the handler's already-retained current path causes
                // nw_endpoint_handler_received_path_update to see old_path == new_path
                // and skip nw_endpoint_handler_path_change cleanly without PAC/lock issues.
                args[1] = st.lastPath;
                totalDropped++;
                if (now - lastReportTime >= 10000) {
                    lastReportTime = now;
                    send({ kind: 'nw-path-guard-tripped', dropped: totalDropped, trips: totalTrips });
                }
                return;
            }

            if (now - st.windowStart > WINDOW_MS) {
                st.windowStart = now;
                st.cooldownUntil = 0;
                st.count = 1;
                st.lastPath = path;
                return;
            }

            st.count++;
            if (st.count > MAX_PER_WINDOW) {
                st.cooldownUntil = now + COOLDOWN_MS;
                args[1] = st.lastPath;
                totalDropped++;
                totalTrips++;
                if (now - lastReportTime >= 10000) {
                    lastReportTime = now;
                    send({ kind: 'nw-path-guard-tripped', dropped: totalDropped, trips: totalTrips });
                }
                return;
            }

            st.lastPath = path;
        }
    });

    send({ kind: 'nw-path-guard-enabled', target: target.toString(), mode: 'attach-pac-safe' });
})();

conversionReady = true;
send({ kind: 'touch-conversion-enabled', pid: Process.id, mode: 'fast-path', remoteServiceID: remoteTouchServiceID.toString() });
