const fs=require('fs'),zlib=require('zlib');
const b=fs.readFileSync('_probe2/app.apk');
let o=0; const found=[];
while(o+30<b.length && b.readUInt32LE(o)===0x04034b50){
 const method=b.readUInt16LE(o+8), csize=b.readUInt32LE(o+18), nlen=b.readUInt16LE(o+26), elen=b.readUInt16LE(o+28);
 const name=b.slice(o+30,o+30+nlen).toString();
 const data=b.slice(o+30+nlen+elen,o+30+nlen+elen+csize);
 if(/^classes\d*\.dex$/.test(name)){
  let d=null; try{ d = method===8 ? zlib.inflateRawSync(data) : data; }catch(e){}
  if(d){ const s=d.toString('latin1');
   for(const m of s.matchAll(/.[\x00-\x20]{0,3}([A-Za-z0-9]{6,9}_[A-Za-z0-9]{4,9})/g)){
     const k=m[1];
     if(/[0-9]/.test(k)&&/[A-Za-z]/.test(k)) found.push([k, name]);
   }
  }
 }
 o+=30+nlen+elen+csize;
}
const uniq=new Map(); for(const [k,f] of found) uniq.set(k,(uniq.get(k)||0)+1);
console.log('uniq',uniq.size);
