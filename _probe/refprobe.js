const { execFileSync } = require('child_process');
const fs = require('fs');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 120000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;
const run = (cmd) => execFileSync('adb', cmd, { encoding: 'buffer', timeout: 120000 });

const token = 'lp' + Date.now().toString(36);
sh(`am start -a android.intent.action.VIEW -d "market://details?id=com.kwshortvideo.kalostv&referrer=${encodeURIComponent('t=' + token)}" -p com.android.vending`);
console.log('token', token);
for (const wait of [1500, 4000, 9000]) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  const buf = run(['exec-out', q('cat /data/data/com.android.vending/databases/xternal_referrer_status.db')]);
  const s = buf.toString('latin1');
  const i = s.indexOf(token);
  console.log(`after ${wait}ms: len=${buf.length} tokenAt=${i}`);
  if (i >= 0) console.log(s.slice(Math.max(0, i - 200), i + 120).replace(/[^\x20-\x7e]/g, '.'));
}
const j = run(['exec-out', q("ls -la /data/data/com.android.vending/databases/ | grep referrer")]);
console.log(j.toString());
