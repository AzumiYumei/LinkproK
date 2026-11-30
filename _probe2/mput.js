const net=require('net'),fs=require('fs');
const P='\\\\.\\pipe\\verge-mihomo-production-0bf3dcde609bb03adef041f48685febb02c682671e501c898d93bc4f8b2ca94c';
const [,,group,target]=process.argv;
const body=Buffer.from(JSON.stringify({name:target}));
const s=net.connect(P); let c=[];
s.on('connect',()=>s.write(Buffer.concat([Buffer.from(`PUT /proxies/${encodeURIComponent(group)} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`),body])));
s.on('data',d=>c.push(d));
s.on('end',()=>{ const b=Buffer.concat(c); console.log(b.toString('utf8').split('\r\n')[0]); });
s.on('error',e=>console.log('ERR',e.code));
