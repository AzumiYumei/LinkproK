const fs=require('fs');
const b=fs.readFileSync(process.argv[2]);
let o=0,out=[];
while(o<b.length){
  let e=b.indexOf('\r\n',o); if(e<0)break;
  const n=parseInt(b.slice(o,e).toString(),16); if(!Number.isFinite(n)||n===0)break;
  out.push(b.slice(e+2,e+2+n)); o=e+2+n+2;
}
fs.writeFileSync(process.argv[2]+'.raw', Buffer.concat(out));
console.log('ok', Buffer.concat(out).length);
