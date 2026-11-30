const { execFileSync } = require('child_process');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 180000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;
try {
  console.log(sh(q("sqlite3 /data/data/com.android.vending/databases/xternal_referrer_status.db '.schema'")));
} catch (e) {
  console.log('sqlite3 err:', e.message.slice(0, 200));
}
try {
  console.log('--- rows ---');
  console.log(sh(q("sqlite3 -header /data/data/com.android.vending/databases/xternal_referrer_status.db 'select * from referrer_status'")));
} catch (e) {
  console.log('rows err:', e.message.slice(0, 200));
}
