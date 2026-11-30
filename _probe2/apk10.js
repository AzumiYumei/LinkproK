const fs=require('fs'),zlib=require('zlib');
const b=fs.readFileSync('_probe2/app.apk');
let o=0;
while(o+30<b.length && b.readUInt32LE(o)===0x04034b50){
 const method=b.readUInt16LE(o+8), csize=b.readUInt32LE(o+18), nlen=b.readUInt16LE(o+26), elen=b.readUInt16LE(o+28);
 const name=b.slice(o+30,o+30+nlen).toString();
 const data=b.slice(o+30+nlen+elen,o+30+nlen+elen+csize);
 if(/^classes\d*\.dex$/.test(name)){
  let d=null; try{ d = method===8 ? zlib.inflateRawSync(data) : data; }catch(e){}
  if(d){const s=d.toString('latin1');
   const i=s.indexOf('GCDSDK');
   if(i>-1){ console.log('---',name,i); console.log(s.slice(Math.max(0,i-300), i+300).replace(/[^ -~]/g,'.')); break; }
  }
 }
 o+=30+nlen+elen+csize;
}
