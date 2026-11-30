const { execFileSync } = require('child_process');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 180000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;
sh(q('adb_root_placeholder').replace('root', 'true'));
// dump db via sqlite3 on device if available, else pull
try {
  console.log(sh(q("sqlite3 /data/data/com.android.vending/databases/xternal_referrer_status.db 'select * from referrer_status' ")));
} catch (e) {
  console.log('sqlite3 err', e.message.slice(0, 160));
}
