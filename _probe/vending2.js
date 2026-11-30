const { execFileSync } = require('child_process');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 180000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;
const out = sh(q('grep -rl testsrc /data/data/com.android.vending/ 2>/dev/null'));
console.log(out || '(no match)');
