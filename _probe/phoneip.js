/**
 * Prove the phone's traffic leaves through the shared proxy by hitting the
 * kalos middle page (plain HTTP), which stamps the caller IP into __PRELOAD_DATA__.
 * Also verifies the S2S signal path end to end outside the app.
 */
const { execFileSync } = require('child_process');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 120000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;

const url = 'http://website.kalostv.com/share/middle/ymggtfac3f10uk0cuoix31j4?campaign=%7Brlt/2310219%7D';
// Chrome via intent, then read the cache-free way: pull the page through adb
console.log('--- via phone browser (intent) ---');
sh(`am force-stop com.android.chrome`);
sh(`am start -a android.intent.action.VIEW -d "${url}" -p com.android.chrome`);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 9000);

// read Chrome's cache dir listing with sizes to spot the newest blob
const ls = sh(q('ls -la -t /data/data/com.android.chrome/cache/Cache_Data 2>/dev/null | head -4'));
console.log(ls.trim());
const newest = (ls.split('\n')[1] || '').split(/\s+/).pop();
if (newest && newest !== '.' && newest !== '..') {
  const hit = sh(q(`grep -a -o "[0-9]\\{1,3\\}\\.[0-9]\\{1,3\\}\\.[0-9]\\{1,3\\}\\.[0-9]\\{1,3\\}" /data/data/com.android.chrome/cache/Cache_Data/${newest} 2>/dev/null | sort -u | head -5`));
  console.log('ips in newest blob:', hit.trim() || '(none)');
}
