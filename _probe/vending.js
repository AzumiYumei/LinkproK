const { execFileSync } = require('child_process');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 120000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;
console.log(sh(q('ls /data/data/com.android.vending/databases/')).slice(0, 500));
