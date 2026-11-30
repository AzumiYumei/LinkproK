/**
 * GAID rotation order test.
 *
 * Suspect: sed-while-GMS-is-alive is lost, because GMS flushes its in-memory
 * prefs copy on force-stop and overwrites our edit. So: kill first, edit, then
 * let GMS respawn and mint.
 */
const { execFileSync } = require('child_process');
function sh(c) {
  try {
    return execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 60000 }).trim();
  } catch (e) {
    return `!${e.status}`;
  }
}
const q = (s) => `su -c ${JSON.stringify(s)}`;
const prefs = '/data/data/com.google.android.gms/shared_prefs/adid_settings.xml';
const read = () => {
  const x = sh(q(`cat ${prefs}`));
  return (x.match(/adid_key">([^<]*)</) || [, x.slice(0, 60)])[1];
};

console.log('start  :', JSON.stringify(read()));
sh('am force-stop com.google.android.gms');
console.log('killed :', JSON.stringify(read()));
sh(q(`sed -i 's|<string name="adid_key">[^<]*</string>|<string name="adid_key"></string>|' ${prefs}`));
sh(q(`sed -i 's|<int name="adid_reset_count" value="[0-9]*"|<int name="adid_reset_count" value="99"|' ${prefs}`));
console.log('edited :', JSON.stringify(read()));
sh("am startservice com.google.android.gms/.ads.identifier.service.AdvertisingIdService");
sh('am start -a android.intent.action.VIEW -d https://api.ipify.org -p com.android.chrome');
for (let i = 0; i < 8; i++) {
  execFileSync('ping', ['-n', '4', '127.0.0.1'], { stdio: 'ignore' });
  console.log(`poll ${i}:`, JSON.stringify(read()));
}
