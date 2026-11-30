const fs=require('fs');
const b=fs.readFileSync('_probe2/app.apk');
let o=0; const hits=new Set();
while(o+30<b.length && b.readUInt32LE(o)===0x04034b50){
 const method=b.readUInt16LE(o+8), csize=b.readUInt32LE(o+18), nlen=b.readUInt16LE(o+26), elen=b.readUInt16LE(o+28);
 const data=b.slice(o+30+nlen+elen,o+30+nlen+elen+csize);
 if(method===0){
  const s=data.toString('latin1');
  // AF dev keys look like 6-9 alnum + '_' + 4-9 alnum (e.g. 5MqxKqxxxxx_xxxxxxx)
  const m=s.match(/\b[A-Za-z0-9]{5,11}_[A-Za-z0-9]{4,9}\b/g)||[];
  for(const x of m){ if(/[0-9]/.test(x)&&/[A-Za-z]/.test(x)) hits.add(x); }
 }
 o+=30+nlen+elen+csize;
}
console.log([...hits].slice(0,60).join('\n'));
