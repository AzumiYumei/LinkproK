// Talk to mihomo's external-controller over the Win named pipe. usage: node mihomo.js GET /proxies
const net = require('net');
const PIPE = process.argv[4] || '\\\\.\\pipe\\verge-mihomo-sidecar-release-0bf3dcde609bb03adef041f48685febb02c682671e501c898d93bc4f8b2ca94c';
const method = process.argv[2] || 'GET';
const path = process.argv[3] || '/version';
const body = process.argv[5] ? Buffer.from(process.argv[5]) : null;

const s = net.connect(PIPE);
let out = '';
s.on('connect', () => {
  const head = `${method} ${path} HTTP/1.1\r\nHost: localhost\r\nAccept: application/json\r\nContent-Type: application/json\r\nContent-Length: ${body ? body.length : 0}\r\nConnection: close\r\n\r\n`;
  s.write(head);
  if (body) s.write(body);
});
s.on('data', (d) => { out += d.toString('utf8'); });
s.on('end', () => {
  const i = out.indexOf('\r\n\r\n');
  const headers = i < 0 ? out : out.slice(0, i);
  const payload = i < 0 ? '' : out.slice(i + 4);
  console.log(headers.split('\r\n')[0]);
  console.log(payload.slice(0, 4000));
});
s.on('error', (e) => console.log('ERR', e.code || e.message));
