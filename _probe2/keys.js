const fs=require('fs'),zlib=require('zlib'),net=require('../src/net');
const b=fs.readFileSync('_probe2/app.apk');
let o=0; const cand=new Set();
while(o+30<b.length && b.readUInt32LE(o)===0x04034b50){
 const method=b.readUInt16LE(o+8), csize=b.readUInt32LE(o+18), nlen=b.readUInt16LE(o+26), elen=b.readUInt16LE(o+28);
 const name=b.slice(o+30,o+30+nlen).toString();
 const data=b.slice(o+30+nlen+elen,o+30+nlen+elen+csize);
 if(/^classes\d*\.dex$/.test(name)){
  let d=null; try{ d = method===8 ? zlib.inflateRawSync(data) : data; }catch(e){}
  if(d){const s=d.toString('latin1');
   for(const m of s.matchAll(/[A-Za-z0-9]{6,9}_[A-Za-z0-9]{4,9}/g)){const k=m[0];const[a,c]=k.split('_');
    if(/[0-9]/.test(a)&&/[A-Za-z]/.test(a)&&/[0-9]/.test(c)&&/[A-Za-z]/.test(c)) cand.add(k);}}
 }
 o+=30+nlen+elen+csize;
}
const list=[...cand];
console.log('trying',list.length);
(async()=>{
 for(const key of list.slice(0,60)){
  const url=`https://gcdsdk.appsflyersdk.com/get_data?af_id=11111111-1111-4111-8111-111111111111&devkey=${key}&os=android&platform=android`;
  try{ const r=await net.request({url,proxy:net.parseProxy('http://127.0.0.1:17890'),timeout:8000});
   const body=String(r.body||'');
   if(r.status===200 && body.trim().startsWith('{')) console.log('HIT',key,r.status,body.slice(0,120));
   else if(r.status!==400) console.log('?',key,r.status,body.slice(0,80));
  }catch(e){}
 }
})();
