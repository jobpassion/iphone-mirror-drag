// Created by jeffery on 2026/11/26.
// Standalone integration test; creates HID objects but sends no system input.
#include <CoreFoundation/CoreFoundation.h>
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

typedef const void *HIDEvent;
extern HIDEvent IOHIDEventCreateRelativePointerEvent(CFAllocatorRef,uint64_t,double,double,double,uint32_t,uint32_t,uint32_t);
extern HIDEvent IOHIDEventCreateScrollEvent(CFAllocatorRef,uint64_t,double,double,double,uint32_t);
extern uint32_t IOHIDEventGetType(HIDEvent);
extern CFArrayRef IOHIDEventGetChildren(HIDEvent);
extern CFIndex IOHIDEventGetIntegerValue(HIDEvent,uint32_t);
extern double IOHIDEventGetFloatValue(HIDEvent,uint32_t);
static void require(int condition,const char *message) {
    if (!condition) { fprintf(stderr,"FAIL: %s\n",message); exit(1); }
}
static uint32_t check(HIDEvent e,int down,double x,double y) {
    require(e && IOHIDEventGetType(e)==11,"hand is digitizer");
    CFArrayRef children=IOHIDEventGetChildren(e);
    require(children && CFArrayGetCount(children)==1,"one finger per hand");
    HIDEvent f=CFArrayGetValueAtIndex(children,0);
    require(IOHIDEventGetType(f)==11,"child is digitizer");
    require(fabs(IOHIDEventGetFloatValue(f,11U<<16)-x)<0.0001,"finger x preserved");
    require(fabs(IOHIDEventGetFloatValue(f,(11U<<16)+1)-y)<0.0001,"finger y preserved");
    require(IOHIDEventGetIntegerValue(f,(11U<<16)+9)==down,"finger touch state");
    require(IOHIDEventGetIntegerValue(f,(11U<<16)+8)==down,"finger range state");
    return (uint32_t)IOHIDEventGetIntegerValue(f,(11U<<16)+6);
}
int main(void) {
    const char *mode=getenv("IPHONE_TOUCH_BRIDGE");
    if (!mode || strcmp(mode,"1")) {
        for (int i=0;i<3;i++) {
            HIDEvent event=IOHIDEventCreateRelativePointerEvent(NULL,100+i,.25,.5,0,i==2?0:1,i?1:0,0);
            require(event && IOHIDEventGetType(event)==17,"observe preserves pointer down/move/up");
            CFRelease(event);
        }
        HIDEvent wheel=IOHIDEventCreateScrollEvent(NULL,104,1,0,0,0);
        require(wheel && IOHIDEventGetType(wheel)==6,"observe preserves wheel");
        CFRelease(wheel);
        puts("PASS: observation preserves pointer down/move/up and wheel");
        return 0;
    }
    HIDEvent events[3];
    const double xs[]={.25,.35,.45}, ys[]={.50,.55,.60};
    uint32_t id=0;
    for (int i=0;i<3;i++) {
        events[i]=IOHIDEventCreateRelativePointerEvent(NULL,100+i,xs[i],ys[i],0,i==2?0:1,i?1:0,0);
        uint32_t current=check(events[i],i!=2,xs[i],ys[i]);
        if(i==0)id=current; else require(current==id,"contact identity stable through release");
        CFRelease(events[i]);
    }
    HIDEvent next=IOHIDEventCreateRelativePointerEvent(NULL,104,.4,.4,0,1,0,0);
    require(check(next,1,.4,.4)!=id,"new press has new identity");CFRelease(next);
    HIDEvent (*cancel)(uint64_t)=dlsym(RTLD_DEFAULT,"TBCancelTouch");
    require(cancel!=NULL,"cancel entry exists");
    HIDEvent end=cancel(105);check(end,0,.4,.4);CFRelease(end);
    require(cancel(106)==NULL,"inactive contact is not released twice");
    HIDEvent hover=IOHIDEventCreateRelativePointerEvent(NULL,106,.4,.4,0,0,0,0);
    require(hover && IOHIDEventGetType(hover)==17,"hover remains pointer");CFRelease(hover);
    HIDEvent invalid=IOHIDEventCreateRelativePointerEvent(NULL,107,400,500,0,1,0,0);
    require(invalid && IOHIDEventGetType(invalid)==17,"unknown coordinate space stays native");CFRelease(invalid);
    HIDEvent scroll=IOHIDEventCreateScrollEvent(NULL,108,1,0,0,0);
    require(scroll && IOHIDEventGetType(scroll)==6,"wheel remains scroll");CFRelease(scroll);
    puts("PASS: interposed pointer call -> hand/finger; stable identity; down/move/up/cancel; coordinates; hover; wheel; invalid-coordinate fallback");
}
