const { execFileSync } = require('child_process');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 120000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;
try {
  const out = sh(q('grep -a -r 66.90.98.106 /data/data/com.android.chrome/cache 2>/dev/null | head -3'));
  console.log('match 66.90.98.106:', out.trim() || '(none)');
} catch (e) { console.log('err', e.message.slice(0, 120)); }
try {
  const out2 = sh(q('ls -t /data/data/com.android.chrome/cache/Cache_Data 2>/dev/null | head -5'));
  console.log('cache files:', out2.trim().replace(/\n/g, ' '));
} catch {}
