const fs=require('fs'),zlib=require('zlib');
const b=fs.readFileSync('_probe2/app.apk');
let o=0; const cand=new Map();
while(o+30<b.length && b.readUInt32LE(o)===0x04034b50){
 const method=b.readUInt16LE(o+8), csize=b.readUInt32LE(o+18), nlen=b.readUInt16LE(o+26), elen=b.readUInt16LE(o+28);
 const name=b.slice(o+30,o+30+nlen).toString();
 const data=b.slice(o+30+nlen+elen,o+30+nlen+elen+csize);
 if(/^classes\d*\.dex$/.test(name)){
  let d=null;
  try{ d = method===8 ? zlib.inflateRawSync(data) : data; }catch(e){}
  if(d){ const s=d.toString('latin1'); for(const m of s.matchAll(/[A-Za-z0-9]{8,11}_[A-Za-z0-9]{5,9}/g)){ const x=m[0]; if(/[0-9]/.test(x)&&/[A-Za-z]/.test(x)) cand.set(x,(cand.get(x)||0)+1); } }
 }
 o+=30+nlen+elen+csize;
}
console.log('n',cand.size);
console.log([...cand.entries()].sort((a,b)=>b[1]-a[1]).slice(0,25).map(([k,v])=>k+' x'+v).join('\n'));
