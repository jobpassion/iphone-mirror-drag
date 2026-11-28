// Created by jeffery on 2026/11/26.
// Experimental in-process pointer -> digitizer bridge. Does not dispatch events.
#include <CoreFoundation/CoreFoundation.h>
#include <dlfcn.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <stdio.h>
#include <unistd.h>
#include <pthread.h>
#include <stdatomic.h>

typedef const void *HIDEvent;
typedef HIDEvent (*FingerFn)(CFAllocatorRef,uint64_t,uint32_t,uint32_t,uint32_t,double,double,double,double,double,boolean_t,boolean_t,uint32_t);
typedef HIDEvent (*HandFn)(CFAllocatorRef,uint64_t,uint32_t,uint32_t,uint32_t,uint32_t,uint32_t,double,double,double,double,double,boolean_t,boolean_t,uint32_t);
typedef void (*AppendFn)(HIDEvent,HIDEvent,uint32_t);
typedef void (*SetFn)(HIDEvent,uint32_t,CFIndex);
extern HIDEvent IOHIDEventCreateRelativePointerEvent(CFAllocatorRef,uint64_t,double,double,double,uint32_t,uint32_t,uint32_t);

enum { Range = 1, Touch = 2, Position = 4, Identity = 32, Cancel = 128 };
static _Thread_local struct { bool active; uint32_t identity; double x,y; uint64_t time; } contact;
static FingerFn fingerFn;
static HandFn handFn;
static AppendFn appendFn;
static SetFn setFn;
static bool ready;
static bool trace;
static atomic_uint traceCount;

__attribute__((constructor)) static void initialize(void) {
    fingerFn = (FingerFn)dlsym(RTLD_DEFAULT,"IOHIDEventCreateDigitizerFingerEvent");
    handFn = (HandFn)dlsym(RTLD_DEFAULT,"IOHIDEventCreateDigitizerEvent");
    appendFn = (AppendFn)dlsym(RTLD_DEFAULT,"IOHIDEventAppendEvent");
    setFn = (SetFn)dlsym(RTLD_DEFAULT,"IOHIDEventSetIntegerValue");
    ready = fingerFn && handFn && appendFn && setFn;
    const char *diagnostics=getenv("IPHONE_TOUCH_TRACE");
    trace=diagnostics && !strcmp(diagnostics,"1");
    if (trace) fprintf(stderr,"TouchBridge: loaded pid=%d ready=%d conversion=%s\n",getpid(),ready,getenv("IPHONE_TOUCH_BRIDGE") ? getenv("IPHONE_TOUCH_BRIDGE") : "0");
}

// Input is the already transformed, normalized display coordinate from the
// translator. A caller must supply one ordered stream per thread/contact.
// Returns a retained hand+finger event, or NULL to preserve native input.
HIDEvent TBCreateTouch(CFAllocatorRef allocator, uint64_t time, double x,
                      double y, uint32_t buttons, bool cancel) {
    if (!ready || !isfinite(x) || !isfinite(y) || x<0 || x>1 || y<0 || y>1) return NULL;
    if (time < contact.time) return NULL;
    // Other mouse buttons retain their native behavior; callers must cancel
    // an active contact explicitly before switching button modes.
    if (buttons & ~1U) return NULL;
    bool down = (buttons & 1U) != 0 && !cancel;
    if (!down && !contact.active) return NULL;
    bool begin = down && !contact.active;
    bool end = !down && contact.active;
    uint32_t identity = begin ? (contact.identity % 254 + 1) : contact.identity;
    uint32_t mask = Position;
    if (begin || end) mask |= Range | Touch;
    if (begin) mask |= Identity;
    if (cancel) mask |= Cancel;
    HIDEvent finger = fingerFn(allocator,time,1,identity,mask,x,y,0,down?1:0,0,down,down,0);
    if (!finger) return NULL;
    HIDEvent hand = handFn(allocator,time,3,0,0,mask,0,x,y,0,0,0,down,down,0);
    if (!hand) { CFRelease(finger); return NULL; }
    // Match the native DirectTouch path's collection and display flags.
    setFn(hand, (11U<<16)+22, 1); // DigitizerIsCollection.
    setFn(hand, (11U<<16)+25, 1); // DigitizerIsDisplayIntegrated.
    setFn(finger, (11U<<16)+25, 1);
    appendFn(hand,finger,0);
    CFRelease(finger);
    contact.active=down; contact.identity=identity;
    contact.x=x; contact.y=y; contact.time=time;
    return hand;
}

HIDEvent TBCancelTouch(uint64_t time) {
    return TBCreateTouch(kCFAllocatorDefault,time,contact.x,contact.y,0,true);
}

// Candidate entry at MouseEventTranslator's existing IOKit creation call.
// Only enabled in an explicitly configured, loadable process. Wheel creation
// is deliberately not interposed. System library validation is not bypassed.
static HIDEvent bridgePointer(CFAllocatorRef allocator,uint64_t time,double x,
                             double y,double z,uint32_t buttons,uint32_t oldButtons,uint32_t options) {
    const char *enabled=getenv("IPHONE_TOUCH_BRIDGE");
    const char *name=getprogname();
    if (trace && atomic_fetch_add_explicit(&traceCount,1,memory_order_relaxed) < 100) {
        uint64_t thread=0;
        pthread_threadid_np(NULL,&thread);
        fprintf(stderr,"TouchBridge: pointer thread=%llu time=%llu xy=%.6f,%.6f buttons=%u old=%u\n",(unsigned long long)thread,(unsigned long long)time,x,y,buttons,oldButtons);
    }
    if (enabled && !strcmp(enabled,"1") && name &&
        (!strcmp(name,"iPhone Mirroring") || !strcmp(name,"TouchBridgeProbe"))) {
        HIDEvent touch=TBCreateTouch(allocator,time,x,y,buttons,false);
        if (touch) return touch;
    }
    return IOHIDEventCreateRelativePointerEvent(allocator,time,x,y,z,buttons,oldButtons,options);
}

__attribute__((used)) static const struct { const void *replacement; const void *original; }
interpose __attribute__((section("__DATA,__interpose"))) = {
    (const void *)bridgePointer, (const void *)IOHIDEventCreateRelativePointerEvent
};
