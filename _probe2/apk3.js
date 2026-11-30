const fs=require('fs');
const b=fs.readFileSync('_probe2/app.apk');
let o=0; const cand=new Map();
while(o+30<b.length && b.readUInt32LE(o)===0x04034b50){
 const method=b.readUInt16LE(o+8), csize=b.readUInt32LE(o+18), nlen=b.readUInt16LE(o+26), elen=b.readUInt16LE(o+28);
 const name=b.slice(o+30,o+30+nlen).toString();
 const data=b.slice(o+30+nlen+elen,o+30+nlen+elen+csize);
 if(method===0 && /^classes\d*\.dex$/.test(name)){
  const s=data.toString('latin1');
  for(const m of s.matchAll(/\b[A-Za-z0-9]{8,11}_[A-Za-z0-9]{5,9}\b/g)){
    const x=m[0]; if(!/^\d|_$/.test(x) && /[0-9]/.test(x)) cand.set(x,(cand.get(x)||0)+1);
  }
 }
 o+=30+nlen+elen+csize;
}
console.log([...cand.entries()].sort((a,b)=>b[1]-a[1]).slice(0,20).map(([k,v])=>k+' x'+v).join('\n'));
