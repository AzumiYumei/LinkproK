const fs=require('fs'),zlib=require('zlib');
const b=fs.readFileSync('_probe2/app.apk');
let o=0; const cand=new Set();
while(o+30<b.length && b.readUInt32LE(o)===0x04034b50){
 const method=b.readUInt16LE(o+8), csize=b.readUInt32LE(o+18), nlen=b.readUInt16LE(o+26), elen=b.readUInt16LE(o+28);
 const name=b.slice(o+30,o+30+nlen).toString();
 const data=b.slice(o+30+nlen+elen,o+30+nlen+elen+csize);
 if(/^classes\d*\.dex$/.test(name)){
  let d=null; try{ d = method===8 ? zlib.inflateRawSync(data) : data; }catch(e){}
  if(d){ const s=d.toString('latin1');
    // AF keys: exactly 6-9 chars then '_' then 4-9 chars, both mixed alnum
    for(const m of s.matchAll(/[A-Za-z0-9]{6,9}_[A-Za-z0-9]{4,9}/g)){
      const [a,bb]=m[0].split('_');
      if(/[0-9]/.test(a)&&/[A-Za-z]/.test(a)&&/[0-9]/.test(bb)&&/[A-Za-z]/.test(bb)) cand.add(m[0]);
    }
  }
 }
 o+=30+nlen+elen+csize;
}
console.log(cand.size); console.log([...cand].slice(0,40).join('\n'));
