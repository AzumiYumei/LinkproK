const net=require('net');
const P='\\\\.\\pipe\\verge-mihomo-production-0bf3dcde609bb03adef041f48685febb02c682671e501c898d93bc4f8b2ca94c';
function dechunk(b){let o=0,out=[];for(;;){const e=b.indexOf('\r\n',o);if(e<0)break;const n=parseInt(b.slice(o,e).toString(),16);if(!n)break;out.push(b.slice(e+2,e+2+n));o=e+2+n+2;}return Buffer.concat(out);}
function get(path){return new Promise(r=>{const s=net.connect(P);let c=[];s.on('connect',()=>s.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nAccept: application/json\r\nConnection: close\r\n\r\n`));s.on('data',d=>c.push(d));s.on('end',()=>{const b=Buffer.concat(c);const i=b.indexOf('\r\n\r\n');r(dechunk(b.slice(i+4)).toString())});s.on('error',e=>r('ERR '+e.code));});}
(async()=>{
  const d=JSON.parse(await get('/proxies'));
  console.log('???? now =', d.proxies['????'] && d.proxies['????'].now);
  console.log('GLOBAL now =', d.proxies['GLOBAL'] && d.proxies['GLOBAL'].now);
  const c=JSON.parse(await get('/configs'));
  console.log('mode =', c.mode);
})();
