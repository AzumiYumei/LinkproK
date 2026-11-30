'use strict';
/**
 * Fake egress proxy for local runs: an HTTP CONNECT proxy that also answers
 * `GET /ip` with a fixed exit, so `pool.verify` sees a real, countryful exit
 * without any outside network.
 */
const http = require('http');

const PORT = Number(process.env.IP) || 9922;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ip: '88.77.66.55', country: 'DE', org: 'Deutsche Telekom' }));
});

server.on('connect', (req, socket) => {
  const [host, port] = req.url.split(':');
  const upstream = require('net').connect(Number(port), host, () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

server.listen(PORT, '127.0.0.1', () => console.log(`exit ${PORT}`));
