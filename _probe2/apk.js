const fs=require('fs'),zlib=require('zlib');
const b=fs.readFileSync('_probe2/app.apk');
// walk local file headers, inflate stored entries, grep for dev key (24 hex-ish)
const out=[];
let o=0;
while(o+30<b.length && b.readUInt32LE(o)===0x04034b50){
 const method=b.readUInt16LE(o+8), csize=b.readUInt32LE(o+18), nlen=b.readUInt16LE(o+26), elen=b.readUInt16LE(o+28);
 const name=b.slice(o+30,o+30+nlen).toString();
 const data=b.slice(o+30+nlen+elen,o+30+nlen+elen+csize);
 if(method===0){out.push([name,data]);}
 o+=30+nlen+elen+csize;
 if(out.length>400) break;
}
console.log('entries',out.length);
let hits=0;
for(const [n,d] of out){
 const s=d.toString('latin1');
 const m=s.match(/[A-Za-z0-9]{6,12}_[A-Za-z0-9]{6,12}/g);
 if(m) for(const x of m.slice(0,3)){ if(hits++<25) console.log(n.slice(0,60),'=>',x); }
}
