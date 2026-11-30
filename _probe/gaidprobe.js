/**
 * Probe the GAID of the attached phone via a throwaway app? Too heavy.
 * Instead: ask GMS for it through `dumpsys` / Settings provider and by
 * comparing what the Play client has cached.
 */
const { execFileSync } = require('child_process');
function sh(c) {
  try {
    return execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 60000 }).trim();
  } catch (e) {
    return `!${e.status} ${e.stderr || ''}`.trim();
  }
}
const q = (s) => `su -c ${JSON.stringify(s)}`;

console.log('adid prefs :', sh(q(`cat /data/data/com.google.android.gms/shared_prefs/adid_settings.xml`)));
console.log('reset count:', sh(q(`grep -o 'adid_reset_count[^/]*' /data/data/com.google.android.gms/shared_prefs/adid_settings.xml`)));
console.log('gms pid    :', sh('pidof com.google.android.gms'));
console.log('vending pid:', sh('pidof com.android.vending'));
console.log('app installed:', sh('pm list packages com.kwshortvideo'));
