// Created by jeffery on 2026/11/26.
// Experimental pointer -> single finger conversion in the original process.
let conversionReady = false;
let touchServiceReady = false;
const contacts = new Map();
const pendingSenders = new Map();
// Learn real sources from the event pipeline; never assign a device to sender 0.
let physicalSender = uint64(0);
// Keep local event senderID=2 so ScreenContinuityUI's local service cache
// passes Report 09 straight to sendHIDReport without failing lookUpServiceInfo.
// Rewrite 2 -> 0x201 at both outbound wire boundaries (HIDServiceProperties.encode
// and ContinuityMirroringSession.sendHIDReport) so remote HIDVirtualServicePool
// creates a fresh HIDVirtualService with primaryUsagePair=(13,4).
const sourceVirtualServiceID = ptr(2);
const touchServiceID = ptr(2);
const remoteTouchServiceID = ptr(0x201);
let nextIdentity = 0, convertedCount = 0;
const pointer = Module.getGlobalExportByName('IOHIDEventCreateRelativePointerEvent');
const type = new NativeFunction(Module.getGlobalExportByName('IOHIDEventGetType'), 'uint', ['pointer']);
const value = new NativeFunction(Module.getGlobalExportByName('IOHIDEventGetFloatValue'), 'double', ['pointer', 'uint']);
let count = 0, hoverCount = 0;
Interceptor.attach(pointer, {
    onEnter(args) {
        this.buttons = args[2].toUInt32();
        this.timestamp = uint64(args[1].toString());
        this.thread = Process.getCurrentThreadId();
        const caller = Process.findModuleByAddress(this.returnAddress);
        this.convertible = caller !== null && caller.name === 'UniversalHIDKit';
        const pressed = args[2].toUInt32() !== 0;
        this.sample = pressed ? count++ < 500 : hoverCount++ < 50;
        if (this.sample) this.info = {thread: Process.getCurrentThreadId(),
            timestamp: args[1].toString(), buttons: args[2].toUInt32(),
            oldButtons: args[3].toUInt32(), caller: this.returnAddress.toString()};
    },
    onLeave(event) {
        if (event.isNull()) return;
        const eventType = type(event);
        const x = value(event, eventType << 16), y = value(event, (eventType << 16) + 1);
        if (this.sample) send({kind: 'pointer', ...this.info, eventType, x, y});
        if (!conversionReady || !touchServiceReady || !this.convertible || eventType !== 17) return;
        const previous = contacts.get(this.thread);
        const valid = Number.isFinite(x) && Number.isFinite(y) && x>=0 && x<=1 && y>=0 && y<=1;
        const cancel = this.buttons > 1 || !valid;
        const down = this.buttons === 1 && !cancel;
        if (!previous && !down) return;
        const identity = previous ? previous.identity : (nextIdentity = nextIdentity % 254 + 1);
        const tx = valid ? x : previous.x, ty = valid ? y : previous.y;
        const mask = 4 | ((!previous || !down) ? 3 : 0) | (!previous ? 32 : 0) | (cancel ? 128 : 0);
        const f = finger(ptr(0),this.timestamp,1,identity,mask,tx,ty,0,down?1:0,0,down?1:0,down?1:0,0);
        if (f.isNull()) return;
        const h = hand(ptr(0),this.timestamp,3,0,0,mask,0,tx,ty,0,0,0,down?1:0,down?1:0,0);
        if (h.isNull()) { release(f); return; }
        setInteger(h,(11<<16)+22,1);
        setInteger(h,(11<<16)+25,1);
        setInteger(f,(11<<16)+25,1);
        append(h,f,0);
        pendingSenders.set(h.toString(),f);
        release(f);
        const original = ptr(event.toString());
        event.replace(h);
        release(original);
        if (down) contacts.set(this.thread,{identity,x:tx,y:ty});
        else contacts.delete(this.thread);
        if (convertedCount++ < 500) send({kind:'touch-converted', phase:cancel?'cancel':!down?'up':previous?'move':'down',
            identity, x:tx, y:ty, thread:this.thread});
    }
});
let wheelCount = 0;
Interceptor.attach(Module.getGlobalExportByName('IOHIDEventCreateScrollEvent'), {
    onEnter(args) {
        this.sample = wheelCount++ < 30;
        this.thread = Process.getCurrentThreadId();
    },
    onLeave(event) {
        if (this.sample && !event.isNull()) send({kind: 'wheel', thread: this.thread, eventType: type(event)});
    }
});

// Validate the real in-process ABI with retained memory objects only.
// None of these objects is handed to the mirror's event/report pipeline.
const native = (name, result, args) => new NativeFunction(Module.getGlobalExportByName(name), result, args);
const hand = native('IOHIDEventCreateDigitizerEvent', 'pointer',
    ['pointer','uint64','uint','uint','uint','uint','uint','double','double','double','double','double','uint','uint','uint']);
const finger = native('IOHIDEventCreateDigitizerFingerEvent', 'pointer',
    ['pointer','uint64','uint','uint','uint','double','double','double','double','double','uint','uint','uint']);
const append = native('IOHIDEventAppendEvent', 'void', ['pointer','pointer','uint']);
const integer = native('IOHIDEventGetIntegerValue', 'long', ['pointer','uint']);
const release = native('CFRelease', 'void', ['pointer']);
const setInteger = native('IOHIDEventSetIntegerValue', 'void', ['pointer','uint','long']);
const setSender = native('IOHIDEventSetSenderID','void',['pointer','uint64']);
Interceptor.attach(Module.getGlobalExportByName('IOHIDEventSetSenderID'), {
    onEnter(args) {
        const key=args[0].toString(), child=pendingSenders.get(key);
        if(!child) return;
        let sender=uint64(args[1].toString());
        const originalSender=sender;
        if(sender.compare(uint64(0))!==0) {
            physicalSender=sender;
            sender=uint64(touchServiceID.toString());
            args[1]=touchServiceID;
        }
        setSender(child,sender);
        pendingSenders.delete(key);
        send({kind:'touch-sender-propagated',sender:sender.toString(),originalSender:originalSender.toString(),binding:'virtual digitizer; physical mouse unchanged'});
    }
});
const localTest = [];
for (const [time, down, mask] of [[1,1,39],[2,1,4],[3,0,7],[4,0,135]]) {
    const f = finger(ptr(0),time,1,1,mask,.25,.5,0,down,0,down,down,0);
    if (f.isNull()) throw new Error('finger creation failed');
    const h = hand(ptr(0),time,3,0,0,mask,0,.25,.5,0,0,0,down,down,0);
    if (h.isNull()) { release(f); throw new Error('hand creation failed'); }
    try {
        append(h,f,0);
        const observed = {handType:type(h), fingerType:type(f),
            touch:Number(integer(f,(11<<16)+9)), x:value(f,11<<16), y:value(f,(11<<16)+1)};
        if (observed.handType !== 11 || observed.fingerType !== 11 || observed.touch !== down ||
            Math.abs(observed.x-.25)>.0001 || Math.abs(observed.y-.5)>.0001) throw new Error('digitizer ABI verification failed: '+JSON.stringify(observed));
        localTest.push(observed);
    } finally { release(f); release(h); }
}
send({kind:'digitizer-memory-test-pass', cases:localTest, dispatched:false});
const hid = Process.enumerateModules().find(m => m.name === 'UniversalHID');
if(hid){const entry=hid.enumerateExports().find(s=>s.name.includes('HIDServicePropertiesV6encode2to')&&s.name.endsWith('KF'));let p=entry.address.strip();const instructions=[];for(let i=0;i<420;i++){const ins=Instruction.parse(p);instructions.push(p+': '+ins);p=ins.next;}send({kind:'service-encoder-full',instructions});}
if (hid) {
    for (const name of ['PointerFilter','DigitizerFilter','ScrollFilter']) {
        const entry = hid.enumerateExports().find(s => s.name.includes(name+'C11filterEvent'));
        if (!entry) continue;
        let calls = 0;
        Interceptor.attach(entry.address, {onEnter() {
            this.sample = calls++ < 150;
            this.result = this.context.x0;
            if (this.sample) send({kind:'filter-enter', filter:name, thread:Process.getCurrentThreadId(),
                self:this.context.x20.toString(), platform:name==='DigitizerFilter'?this.context.x20.add(16).readU8():null});
        }, onLeave(result) {
            if (this.sample) {
                try { const reports=this.context.x1;
                    send({kind:'filter-result',filter:name, notify:result.toInt32(), reports:reports.toString(), count:reports.add(16).readU32(),
                        bytes:hexdump(reports,{length:80,header:false,ansi:false})});
                    if(name==='DigitizerFilter' && reports.add(16).readU32()) {
                        const storage=reports.add(40).readPointer().and(ptr('0x0000ffffffffffff'));
                        send({kind:'report-storage',bytes:hexdump(storage,{length:128,header:false,ansi:false})});
                        send({kind:'report-payload',bytes:hexdump(storage.add(16).readPointer(),{length:58,header:false,ansi:false})});
                    }
                }
                catch (_) {}
            }
        }});
        if (name === 'DigitizerFilter') {
            const instructions=[];
            let p=entry.address.strip();
            for(let i=0;i<1400;i++) {const ins=Instruction.parse(p); instructions.push(p+': '+ins); p=ins.next;}
            send({kind:'digitizer-disassembly',instructions});
        }
    }
}
if (hid) send({kind:'report-symbols', module:hid.path,
    symbols:hid.enumerateExports().concat(hid.enumerateSymbols()).filter(s => /Filter|HIDReport/.test(s.name))
        .map(s => ({name:s.name,address:s.address.toString()}))});
if(hid) send({kind:'service-symbols',symbols:hid.enumerateExports().concat(hid.enumerateSymbols())
    .filter(s=>/HIDServiceProperties|HIDEventService|PlatformO|HIDDeviceTypeO/.test(s.name)).map(s=>({name:s.name,address:s.address.toString()}))});
for(const module of Process.enumerateModules().filter(m=>/ScreenContinuityUI|ScreenSharingKit/.test(m.name))) {
 send({kind:'service-update-symbols',module:module.name,symbols:module.enumerateExports().concat(module.enumerateSymbols()).filter(s=>/HID/i.test(s.name)&&/service|device|update/i.test(s.name)).map(s=>({name:s.name,address:s.address.toString()}))});
}
send({kind:'runtime-capabilities',objc:typeof ObjC});
// Re-publish the existing service set only after the connected input path runs.
// Leave registry objects and Swift Set members immutable; change outgoing encoding only.
// Hot attachment can miss lookUpServiceInfo entirely (cached/inlined lookup).
// Arm the existing connected update comparator immediately, so the next real
// service update serializes the declaration even when lookup is never called.
let resendArmed = true, resendStarted = false;
send({kind:'service-resend-armed',trigger:'next connected HID service update'});
const ui = Process.findModuleByName('ScreenContinuityUI');
if (ui) Interceptor.attach(ui.base.add(0xe9530), {
 onEnter() { this.force = resendArmed && this.returnAddress.equals(ui.base.add(0xe3fa0)); },
 onLeave(result) { if(this.force) { resendArmed=false; result.replace(0); send({kind:'service-resend-dedup-bypassed'}); } }
});
const swiftRetain = native('swift_retain','pointer',['pointer']);
const swiftRelease = native('swift_release','void',['pointer']);
function republishServices(owner) {
 const getter=owner.readPointer().strip('da').add(0x88).readPointer().strip();
 // ABI checked for the current framework: enclosingInstance getter at +0x48.
 const call=Instruction.parse(getter.add(0x48));
 if(call.mnemonic!=='bl')throw new Error('Unsupported Published getter layout');
 const publishedGetter=ptr(call.operands[0].value);
 const setter=publishedGetter.add(16);
 // Resolve the same two key path patterns used by the checked getter.
 const getKeyPath=native('swift_getKeyPath','pointer',['pointer']);
 const pattern=offset=>{
  const page=Instruction.parse(getter.add(offset)),add=Instruction.parse(getter.add(offset+4));
  if(page.mnemonic!=='adrp'||add.mnemonic!=='add')throw new Error('Unsupported key path layout');
  return ptr(page.operands[1].value).add(add.operands[2].value);
 };
 const key1=getKeyPath(pattern(0x18)),key2=getKeyPath(pattern(0x28));
 const bridge=Memory.alloc(Process.pageSize);
 Memory.patchCode(bridge,64,code=>{
  const w=new Arm64Writer(code,{pc:bridge});
  w.putInstruction(0xa9bf7bf4); // stp x20,x30,[sp,#-16]!
  w.putInstruction(0xaa0003f4); // mov x20,x0 (Swift self)
  w.putLdrRegAddress('x16',getter.sign('ia'));w.putBlrReg('x16');
  w.putInstruction(0xa8c17bf4);w.putRet();w.flush();
 });
 let services;
 services=new NativeFunction(bridge.sign('ia'),'pointer',['pointer'])(owner);
 const storage=Memory.alloc(8);storage.writePointer(services);
 resendArmed=true;
 // This setter consumes the set, retained self AND both key paths.
 // Releasing the key paths again corrupts the next asynchronous Published getter.
 new NativeFunction(setter.sign('ia'),'void',['pointer','pointer','pointer','pointer'])(storage,swiftRetain(owner),key1,key2);
 send({kind:'service-set-republished',owner:owner.toString(),services:services.toString()});
}
const ssk=Process.findModuleByName('ScreenSharingKit');
if(ssk) {
 for(const part of ['C17lookUpServiceInfo','C18currentHIDServices','C011featureFlagF0']) {
  const entry=ssk.enumerateExports().find(s=>s.name.includes('UHIDBackedHIDServicePrimitives'+part)&&!s.name.endsWith('Tq')&&!s.name.endsWith('MV'));
  if(!entry)continue;
  let p=entry.address.strip();const instructions=[];
  for(let i=0;i<(part.includes('feature')?700:100);i++){const ins=Instruction.parse(p);instructions.push(p+': '+ins);p=ins.next;}
  send({kind:'update-entry-disassembly',name:entry.name,instructions});
 }
 const lookup=ssk.enumerateExports().find(s=>s.name.includes('UHIDBackedHIDServicePrimitivesC17lookUpServiceInfo'));
 const decodeSwiftData=(w0,w1)=>{
  try{
   const kind=w1.shr(62).toUInt32();
   if(kind===0){
    const len=w1.shr(56).and(0x3f).toUInt32();
    const buf=Memory.alloc(16);buf.writePointer(w0);buf.add(8).writePointer(w1);
    const bytes=[];for(let i=0;i<Math.min(len,14);i++)bytes.push(buf.add(i).readU8().toString(16).padStart(2,'0'));
    return {kind:'inline',len,head:bytes.join(' ')};
   }
   const rep=w1.and(ptr('0x0000ffffffffffff'));
   if(!Process.findRangeByAddress(rep))return {kind:'unknown',w0:w0.toString(),w1:w1.toString()};
   const base=rep.add(16).readPointer();
   const start=w0.toUInt32(),end=w0.shr(32).toUInt32();
   const len=end>=start?end-start:0;
   if(len>0&&len<4096&&Process.findRangeByAddress(base.add(start))){
    const bytes=[];for(let i=0;i<Math.min(len,16);i++)bytes.push(base.add(start+i).readU8().toString(16).padStart(2,'0'));
    return {kind:'large',len,head:bytes.join(' ')};
   }
   return {kind:'large-unreadable',start,end,base:base.toString()};
  }catch(e){return {error:String(e)};}
 };
 let n=0,lookupCalls=0;
 Interceptor.attach(lookup.address,{onEnter(){
  this.owner=this.context.x20;
  this.out=this.context.x8;
  this.sample=lookupCalls++<120;
  if(this.sample)this.req={senderID:this.context.x2.toString(),report:decodeSwiftData(this.context.x0,this.context.x1)};
  if(n++>=1)return;
  const owner=this.context.x20,metadata=owner.readPointer().strip('da');
  send({kind:'service-owner',self:owner.toString(),thread:Process.getCurrentThreadId(),metadata:metadata.toString()});
  for(const offset of [0x88,0x90,0x98]){
   const entry=metadata.add(offset).readPointer().strip();let p=entry;const instructions=[];
   for(let i=0;i<90;i++){const ins=Instruction.parse(p);instructions.push(p+': '+ins);p=ins.next;}
   send({kind:'published-accessor',offset,entry:entry.toString(),instructions});
  }
 },onLeave(){
  if(this.sample){
   let words=null;
   try{if(Process.findRangeByAddress(this.out))words=[0,8,16,24].map(o=>this.out.add(o).readPointer().toString());}catch(_){}
   send({kind:'lookup-service-info',...this.req,outWords:words});
  }
  if(resendStarted)return;
  resendStarted=true;
  try {republishServices(this.owner);}catch(error){send({kind:'service-resend-error',error:String(error),stack:error.stack});}
 }});
 for(const sym of ssk.enumerateExports().filter(s=>s.name.includes('sendHIDReport')&&!s.name.endsWith('Tu')&&!s.name.endsWith('Tq'))){
  let p=sym.address.strip();const instructions=[];
  for(let i=0;i<60;i++){try{const ins=Instruction.parse(p);instructions.push(p+': '+ins);p=ins.next;}catch(_){break;}}
  send({kind:'send-hid-report-disassembly',name:sym.name,address:p.toString(),instructions});
  let sendCalls=0;
  try{
   Interceptor.attach(sym.address,{onEnter(){
    const ctx=this.context;
    const isContinuity=sym.name.includes('ContinuityMirroringSession');
    const d12=decodeSwiftData(ctx.x1,ctx.x2);
    let rewritten=false;
    if(isContinuity&&d12&&d12.len===58&&d12.head&&d12.head.startsWith('09 ')&&Process.findRangeByAddress(ctx.x0)){
     try{
      if(ctx.x0.add(16).readU64().equals(uint64(2))){
       ctx.x0.add(16).writeU64(uint64(remoteTouchServiceID.toString()));
       rewritten=true;
      }
     }catch(_){}
    }
    if(sendCalls++>=120)return;
    let senderWords=null;
    try{if(Process.findRangeByAddress(ctx.x0))senderWords=[0,8,16,24].map(o=>ctx.x0.add(o).readU64().toString(16));}catch(_){}
    send({kind:'send-hid-report',fn:isContinuity?'ContinuityMirroringSession':'MirroringSession',
     rewritten,x0:ctx.x0.toString(),senderWords,x1:ctx.x1.toString(),x2:ctx.x2.toString(),x3:ctx.x3.toString(),x4:ctx.x4.toString(),x5:ctx.x5.toString(),
     data12:d12,data23:decodeSwiftData(ctx.x2,ctx.x3)});
   }});
  }catch(e){send({kind:'hook-skipped',name:sym.name,error:String(e)});}
 }
}
if(hid) for(const s of hid.enumerateExports().filter(s=>s.name.includes('HIDServicePropertiesV7service')&&s.name.endsWith('tKcfC'))) {
 let p=s.address.strip(),instructions=[];
 for(let i=0;i<200;i++){const ins=Instruction.parse(p);instructions.push(p+': '+ins);p=ins.next;}
 send({kind:'property-disassembly',name:s.name,instructions});
}
if(hid) {
 const e=hid.enumerateExports().find(s=>s.name.includes('HIDServicePropertiesV24dictionaryRepresentation')&&s.name.endsWith('vg'));
 const get=native('CFDictionaryGetValue','pointer',['pointer','pointer']);
 const str=native('CFStringCreateWithCString','pointer',['pointer','pointer','uint']);
 const desc=native('CFCopyDescription','pointer',['pointer']);
 const utf=native('CFStringGetCString','bool',['pointer','pointer','long','uint']);
 const keys=['PrimaryUsagePage','PrimaryUsage','DisplayIntegrated','DeviceUsagePairs','HIDDeviceType','DeviceTypeHint','ReportDescriptor'].map(k=>[k,str(ptr(0),Memory.allocUtf8String(k),0x08000100)]);
 const dictCount=native('CFDictionaryGetCount','long',['pointer']);
 const dictKeysAndValues=native('CFDictionaryGetKeysAndValues','void',['pointer','pointer','pointer']);
 const listDictKeys=dict=>{
  const c=Number(dictCount(dict));if(c<=0||c>256)return [];
  const ks=Memory.alloc(c*8);dictKeysAndValues(dict,ks,ptr(0));
  const out=[];const b=Memory.alloc(256);
  for(let i=0;i<c;i++){const k=ks.add(i*8).readPointer();if(utf(k,b,256,0x08000100))out.push(b.readUtf8String());}
  return out;
 };
 let n=0;
 Interceptor.attach(e.address,{onEnter(args){
  if(!args[0].equals(touchServiceID)||n++>10)return;
  const fields={};
  for(const [k,key] of keys){const v=get(args[1],key); if(v.isNull())continue;const d=desc(v),b=Memory.alloc(2048);if(utf(d,b,2048,0x08000100))fields[k]=b.readUtf8String();release(d);}
  send({kind:'mouse-service-properties',fields});
 }});
 const create=hid.enumerateExports().find(s=>s.name.includes('HIDServicePropertiesV7service')&&s.name.endsWith('tKcfC'));
 const put=native('CFDictionarySetValue','void',['pointer','pointer','pointer']);
 const number=native('CFNumberCreate','pointer',['pointer','int','pointer']);
 const props=[['PrimaryUsagePage',13],['PrimaryUsage',4],['DisplayIntegrated',1]].map(([k,v])=>{
  const b=Memory.alloc(4);b.writeS32(v);return [str(ptr(0),Memory.allocUtf8String(k),0x08000100),number(ptr(0),3,b)];
 });
 // A connection may serialize cached properties without reconstructing the service.
 // Modify only its outgoing copy; never change the system HID registry.
 const encode=hid.enumerateExports().find(s=>s.name.includes('HIDServicePropertiesV6encode2to')&&s.name.endsWith('KF'));
 const copy=native('CFDictionaryCreateMutableCopy','pointer',['pointer','long','pointer']);
 const arrayCopy=native('CFArrayCreateMutableCopy','pointer',['pointer','long','pointer']);
 const arrayInsert=native('CFArrayInsertValueAtIndex','void',['pointer','long','pointer']);
 const remove=native('CFDictionaryRemoveValue','void',['pointer','pointer']);
 // Use the borrowing property getter. The enum initializer consumes its dictionary.
 const classify=hid.enumerateExports().find(s=>s.name.includes('HIDServicePropertiesV10deviceType')&&s.name.endsWith('Ovg'));
 const classifyProperties=new NativeFunction(classify.address,'uint',['pointer','pointer']);
 const dictionaryCreate=native('CFDictionaryCreateMutable','pointer',['pointer','long','pointer','pointer']);
 const usagePairsKey=keys.find(([k])=>k==='DeviceUsagePairs')[1];
 const touchUsage=dictionaryCreate(ptr(0),0,Module.getGlobalExportByName('kCFTypeDictionaryKeyCallBacks'),Module.getGlobalExportByName('kCFTypeDictionaryValueCallBacks'));
 for(const [k,v] of [['DeviceUsagePage',13],['DeviceUsage',4]]) {
  const key=str(ptr(0),Memory.allocUtf8String(k),0x08000100),b=Memory.alloc(4);b.writeS32(v);
  const num=number(ptr(0),3,b);put(touchUsage,key,num);release(key);release(num);
 }
 const classificationTest=dictionaryCreate(ptr(0),0,Module.getGlobalExportByName('kCFTypeDictionaryKeyCallBacks'),Module.getGlobalExportByName('kCFTypeDictionaryValueCallBacks'));
 for(const [key,num] of props)put(classificationTest,key,num);
 const classificationResult=classifyProperties(touchServiceID,classificationTest)&255;
 release(classificationTest);
 send({kind:'touch-classification-selftest',deviceType:classificationResult,expected:1,dispatched:false});
 if(classificationResult!==1)throw new Error('Native touchscreen classification failed');
 Interceptor.attach(encode.address,{onEnter(args){
  const senderStr=args[1].toString();
  const allKeys=listDictKeys(args[2]);
  if(!args[1].equals(sourceVirtualServiceID)){
   send({kind:'other-service-encode-entered',sender:senderStr,allKeys,deviceType:classifyProperties(args[1],args[2])&255});
   return;
  }
  const fields={};
  for(const [k,key] of keys){const v=get(args[2],key);if(v.isNull())continue;const d=desc(v),b=Memory.alloc(2048);if(utf(d,b,2048,0x08000100))fields[k]=b.readUtf8String();release(d);}
  this.storage=copy(ptr(0),0,args[2]);
  if(this.storage.isNull())return;
  for(const [k,v] of props)put(this.storage,k,v);
  // The system recognizes Mouse/Trackpad hints before inspecting usages.
  // Clear the hint on this outgoing copy, otherwise PrimaryUsage cannot win.
  remove(this.storage,keys.find(([k])=>k==='DeviceTypeHint')[1]);
  const originalPairs=get(this.storage,usagePairsKey);
  if(!originalPairs.isNull()) {
   const pairs=arrayCopy(ptr(0),0,originalPairs);
   if(!pairs.isNull()){arrayInsert(pairs,0,touchUsage);put(this.storage,usagePairsKey,pairs);release(pairs);}
  }
  const deviceType=classifyProperties(remoteTouchServiceID,this.storage)&255;
  if(deviceType!==1){send({kind:'touch-service-classification-rejected',deviceType,original:fields,allKeys});release(this.storage);this.storage=null;return;}
  args[1]=remoteTouchServiceID;
  args[2]=this.storage;
  send({kind:'touch-service-encode-entered',sourceSender:senderStr,sender:remoteTouchServiceID.toString(),allKeys,original:fields,deviceType,primaryUsagePage:13,primaryUsage:4,usagePairs:'touch screen first; original mouse usages retained',remoteAccepted:false});
 },onLeave(){
  if(this.storage&&!this.storage.isNull()){
   if(this.context.x21.isNull()){
    touchServiceReady=true;
    send({kind:'touch-service-encoding-completed',sender:remoteTouchServiceID.toString(),remoteAccepted:false});
   }else send({kind:'touch-service-encoding-failed',error:this.context.x21.toString()});
   release(this.storage);
  }
 }});
}
conversionReady = true;
let reads = 0;
Interceptor.attach(Module.getGlobalExportByName('IOHIDEventGetIntegerValue'), {
    onEnter(args) {
        const m = Process.findModuleByAddress(this.returnAddress);
        this.sample = m !== null && m.name === 'UniversalHID' && reads++ < 180;
        if(this.sample) this.record = {kind:'filter-field', event:args[0].toString(),field:args[1].toUInt32(),caller:this.returnAddress.toString()};
    }, onLeave(result) {if(this.sample) send({...this.record,value:result.toInt32()});}
});
send({kind: 'touch-conversion-enabled', pid: Process.id, pointer: pointer.toString(),
    conversion: true, wheel: 'native unchanged', note: 'Remote touch behavior still requires verification.'});
