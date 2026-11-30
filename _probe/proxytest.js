const net = require('net');
const tls = require('tls');

function connectTunnel({ proxy, host, port }) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxy.port, proxy.host, () => {
      const auth = proxy.user
        ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.user}:${proxy.pass || ''}`).toString('base64')}\r\n`
        : '';
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
    });
    let buf = '';
    const onData = (c) => {
      buf += c.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        sock.removeListener('data', onData);
        const status = Number(buf.split(' ')[1]);
        if (status !== 200) return reject(new Error('CONNECT ' + status));
        resolve(sock);
      }
    };
    sock.on('data', onData);
    sock.once('error', reject);
    sock.setTimeout(10000, () => reject(new Error('proxy timeout')));
  });
}

(async () => {
  const sock = await connectTunnel({ proxy: { host: '127.0.0.1', port: 7897 }, host: 'impressions.onelink.me', port: 443 });
  const t = tls.connect({ socket: sock, servername: 'impressions.onelink.me' });
  await new Promise((r) => t.once('secureConnect', r));
  t.write('GET /r6TI?af_impression=true&gps_adid=38400000-8cf0-11bd-b23e-10b96e40000d&c=proxytest HTTP/1.1\r\nHost: impressions.onelink.me\r\nUser-Agent: Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/111 Safari/537.36\r\nAccept: */*\r\nConnection: close\r\n\r\n');
  let out = '';
  t.on('data', (c) => (out += c.toString()));
  await new Promise((r) => t.on('close', r));
  console.log(out.split('\r\n').slice(0, 6).join('\n'));
  console.log('...body:', out.split('\r\n\r\n')[1]);
})();
