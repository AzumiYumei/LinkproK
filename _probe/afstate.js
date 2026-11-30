/**
 * Fetch AppsFlyer's own debug dump of the last attribution attempt.
 * Requires AF debug mode; best effort either way.
 */
const { execFileSync } = require('child_process');
const pkg = 'com.kwshortvideo.kalostv';

function sh(c) {
  try {
    return execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 60000 }).trim();
  } catch (e) {
    return '';
  }
}

console.log('prefs dir:');
console.log(sh(`su -c 'ls -la /data/data/${pkg}/shared_prefs/'`));
console.log('\nAFRequestCache:');
console.log(sh(`su -c 'ls -laR /data/data/${pkg}/files/AFRequestCache 2>/dev/null'`));
console.log('\nappsflyer prefs (head):');
console.log(sh(`su -c 'head -c 2000 /data/data/${pkg}/shared_prefs/appsflyer-data.xml'`));
