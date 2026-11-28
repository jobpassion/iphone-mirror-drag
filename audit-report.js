// Created by jeffery on 2026/11/26.
// Read-only report ABI inspection. No event replacement or device declaration edits.
const hid = Process.findModuleByName('UniversalHID');
if (!hid) throw new Error('UniversalHID is not loaded');
for (const entry of hid.enumerateExports().filter(s =>
    /DigitizerReportV10descriptor|DigitizerReportV6report|HIDReportDescriptorV.*(data|bytes|raw)/.test(s.name))) {
    const instructions=[];
    let p=entry.address.strip();
    for(let i=0;i<(entry.name.includes('10descriptor')?650:80);i++) {
        try {const ins=Instruction.parse(p);instructions.push(p+': '+ins);p=ins.next;}catch(_){break;}
    }
    send({kind:'report-abi',name:entry.name,address:entry.address.strip().toString(),instructions});
}
send({kind:'report-audit-ready',pid:Process.id,conversion:false,deviceDeclarationChanges:false});
const descriptor=hid.enumerateExports().find(s=>s.name.includes('DigitizerReportV10descriptor'));
const entry=descriptor.address.strip();
// Verified cache helper writes its 16-byte result through Swift's x8 register.
// Use a dedicated ABI adapter; never declare this getter as a C struct return.
const result=Memory.alloc(16),bridge=Memory.alloc(Process.pageSize);
Memory.patchCode(bridge,64,code=>{
 const w=new Arm64Writer(code,{pc:bridge});w.putInstruction(0xa9bf7bf4);
 w.putInstruction(0xaa0003e8); // mov x8,x0 (indirect result)
 w.putLdrRegAddress('x16',descriptor.address);w.putBlrReg('x16');
 w.putInstruction(0xa8c17bf4);w.putRet();w.flush();
});
new NativeFunction(bridge.sign('ia'),'void',['pointer'])(result);
// Read the initialized cache without interpreting the getter's return registers.
const cache=ptr(Instruction.parse(entry).operands[1].value).add(Instruction.parse(entry.add(4)).operands[2].value);
const words=[cache.readPointer(),cache.add(8).readPointer()];
send({kind:'descriptor-data-words',words:words.map(p=>p.toString())});
if(Process.findRangeByAddress(words[0]))send({kind:'descriptor-first-storage',bytes:hexdump(words[0],{length:240,header:false,ansi:false})});
const representation=words[1].and(ptr('0x0000ffffffffffff'));
if(Process.findRangeByAddress(representation)) {
 send({kind:'descriptor-storage',bytes:hexdump(representation,{length:48,header:false,ansi:false})});
 const bytes=representation.add(16).readPointer();
 const start=words[0].toUInt32(),end=words[0].shr(32).toUInt32();
 if(end>=start&&end-start<8192&&Process.findRangeByAddress(bytes))send({kind:'descriptor-bytes',start,end,bytes:hexdump(bytes.add(start),{length:end-start,header:false,ansi:false})});
}
// Inspect serialization separately from report creation: a report can be valid
// locally while the remote device declaration binds it to another collection.
for (const module of Process.enumerateModules().filter(m=>/UniversalHID|ScreenSharing/.test(m.name))) {
 for (const symbol of module.enumerateExports().filter(s=>
  /HIDServiceProperties.*(encode|descriptor|reportDescriptor|deviceType)|HIDDeviceTypeO.*(descriptionSSvg|properties|deviceD4Hint)|HIDReportDescriptor.*(append|init|data)|HIDReport.*encode/.test(s.name))) {
  const instructions=[];let p=symbol.address.strip();
  for(let i=0;i<160;i++){try{const ins=Instruction.parse(p);instructions.push(p+': '+ins);p=ins.next;}catch(_){break;}}
  send({kind:'serialization-abi',module:module.name,name:symbol.name,address:symbol.address.strip().toString(),instructions});
  if(module.name==='UniversalHID'&&symbol.name.includes('HIDServicePropertiesV6encode2to')) {
   const targets=new Set();
   for(const line of instructions){const match=line.match(/: bl #(0x[0-9a-f]+)/);if(match&&module.base.compare(ptr(match[1]))<=0&&ptr(match[1]).compare(module.base.add(module.size))<0)targets.add(match[1]);}
   for(const address of targets){let p=ptr(address);const body=[];for(let i=0;i<35;i++){try{const ins=Instruction.parse(p);body.push(p+': '+ins);p=ins.next;if(ins.mnemonic==='ret'||ins.mnemonic==='retab')break;}catch(_){break;}}send({kind:'serialization-helper',address,instructions:body});}
  }
 }
}
const branch=Instruction.parse(entry.add(28));
const initializerPage=Instruction.parse(entry.add(16)),initializerAdd=Instruction.parse(entry.add(20));
for(const [label,address,length] of [
 ['descriptor-cache-helper',ptr(branch.operands[0].value),90],
 ['descriptor-cache-core',ptr(Instruction.parse(ptr(branch.operands[0].value).add(8)).operands[0].value),110],
 ['descriptor-initializer',ptr(initializerPage.operands[1].value).add(initializerAdd.operands[2].value),800]]) {
 let p=address;const instructions=[];
 for(let i=0;i<length;i++){try{const ins=Instruction.parse(p);instructions.push(p+': '+ins);p=ins.next;}catch(_){break;}}
 send({kind:'descriptor-implementation',label,instructions});
}
