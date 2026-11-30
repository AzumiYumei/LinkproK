const fs=require('fs');
const b=fs.readFileSync('_probe2/app.apk');
// AndroidManifest is usually stored or deflated; grab via simple scan of the zip for 'appsflyer' keys in resources.arsc & manifest
const s=b.toString('latin1');
for(const m of s.matchAll(/[A-Za-z0-9]{6,9}_[A-Za-z0-9]{4,9}/g)){
 const k=m[0]; const a=k.split('_')[0];
 if(/af|appsflyer/i.test(s.slice(Math.max(0,m.index-60),m.index))) {}
}
// Look for af dev key next to strings like "AF_DEV_KEY" or "com.appsflyer"
const idx=[]; let p=-1;
while((p=s.indexOf('appsflyer',p+1))>-1) idx.push(p);
console.log('appsflyer mentions (raw apk):', idx.length);
const set=new Set();
for(const i of idx.slice(0,400)){
 const win=s.slice(i, i+400);
 for(const m of win.matchAll(/[A-Za-z0-9]{6,9}_[A-Za-z0-9]{4,9}/g)){const k=m[0];const[a,c]=k.split('_');if(/[0-9]/.test(a)&&/[A-Za-z]/.test(a)&&/[0-9]/.test(c)&&/[A-Za-z]/.test(c))set.add(k);}
}
console.log([...set].slice(0,30).join('\n'));
