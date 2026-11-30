const net=require('net');
const P='\\\\.\\pipe\\verge-mihomo-production-0bf3dcde609bb03adef041f48685febb02c682671e501c898d93bc4f8b2ca94c';
const path=process.argv[2]||'/proxies'; const out=process.argv[3];
const fs=require('fs');
const s=net.connect(P); let chunks=[];
s.on('connect',()=>s.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nAccept: application/json\r\nConnection: close\r\n\r\n`));
s.on('data',d=>chunks.push(d));
s.on('end',()=>{ const b=Buffer.concat(chunks); const i=b.indexOf('\r\n\r\n'); fs.writeFileSync(out, b.slice(i+4)); console.log('bytes', b.length-i-4); });
s.on('error',e=>console.log('ERR',e.code));
