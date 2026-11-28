// Created by jeffery on 2026/11/26.
// Read shared-cache stubs in this diagnostic process; never attach to another app.
#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <dlfcn.h>
#include <mach-o/dyld.h>
#include <mach/mach.h>
#include <mach/mach_vm.h>
#include <ptrauth.h>

static int readself(uint64_t address, void *buffer, size_t size) {
    mach_vm_size_t copied = 0;
    return mach_vm_read_overwrite(mach_task_self(), address, size,
               (mach_vm_address_t)buffer, &copied) == KERN_SUCCESS && copied == size;
}
int main(void) {
    void *framework = dlopen("/System/Library/PrivateFrameworks/UniversalHIDKit.framework/UniversalHIDKit", RTLD_LAZY);
    if (!framework) { fprintf(stderr, "%s\n", dlerror()); return 1; }
    intptr_t slide = 0; int found = 0;
    for (uint32_t i = 0; i < _dyld_image_count(); ++i) {
        if (strstr(_dyld_get_image_name(i), "/UniversalHIDKit.framework/")) {
            slide = _dyld_get_image_vmaddr_slide(i);
            uint64_t preferred = (uint64_t)_dyld_get_image_header(i) - slide;
            if (preferred != 0x2b2416000ULL) {
                fprintf(stderr, "Cache layout differs: %#llx; stop rather than guessing.\n", preferred); return 2;
            }
            found = 1; break;
        }
    }
    if (!found) return 3;
    uint64_t addresses[] = {0x2b80bee70ULL, 0x2b80beea0ULL, 0x2b80bee40ULL, 0x2b80bee50ULL};
    for (unsigned i = 0; i < 4; ++i) {
        uint64_t address = addresses[i] + slide;
        uint32_t words[4];
        if (!readself(address, words, sizeof(words))) return 4;
        printf("stub %#llx: %08x %08x %08x %08x\n", addresses[i], words[0], words[1], words[2], words[3]);
        // ADRP Xn, page ; ADD Xn, Xn, imm12 ; LDR Xm, [Xn] ; BRAA Xm, Xn.
        if ((words[0] & 0x9f000000) != 0x90000000 || (words[1] & 0xffc00000) != 0x91000000) continue;
        int64_t imm = ((words[0] >> 29) & 3) | (((words[0] >> 5) & 0x7ffff) << 2);
        if (imm & (1 << 20)) imm -= (1 << 21);
        uint64_t slot = (address & ~0xfffULL) + imm * 4096 + ((words[1] >> 10) & 0xfff);
        uint64_t raw;
        if (!readself(slot, &raw, sizeof(raw))) return 5;
        void *target = ptrauth_strip((void *)raw, ptrauth_key_function_pointer);
        Dl_info info = {0};
        if (dladdr(target, &info)) printf("  target %s in %s\n", info.dli_sname ? info.dli_sname : "<unnamed>", info.dli_fname);
    }
    return 0;
}
