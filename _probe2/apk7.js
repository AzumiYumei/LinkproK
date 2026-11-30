const fs=require('fs'),zlib=require('zlib');
const b=fs.readFileSync('_probe2/app.apk');
let o=0; const out=[];
while(o+30<b.length && b.readUInt32LE(o)===0x04034b50){
 const method=b.readUInt16LE(o+8), csize=b.readUInt32LE(o+18), nlen=b.readUInt16LE(o+26), elen=b.readUInt16LE(o+28);
 const name=b.slice(o+30,o+30+nlen).toString();
 const data=b.slice(o+30+nlen+elen,o+30+nlen+elen+csize);
 if(/^classes\d*\.dex$/.test(name)){
  let d=null; try{ d = method===8 ? zlib.inflateRawSync(data) : data; }catch(e){}
  if(d){const s=d.toString('latin1');
   for(const m of s.matchAll(/[a-z0-9/._-]*(?:gcdsdk|get_data|devkey)[a-z0-9/._-]*/gi)) out.push([name,m[0]]);
  }
 }
 o+=30+nlen+elen+csize;
}
const u=new Map(); for(const [f,x] of out) u.set(x,f);
console.log([...u.keys()].slice(0,40).join('\n'));
