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
  const m = x.match(/adid_key">([^<]*)</);
  return m ? m[1] : x.slice(0, 80);
};

// clear like resetGaid does, then bounce and ask GMS for an id
sh(q(`sed -i 's|<string name="adid_key">[^<]*</string>|<string name="adid_key"></string>|' ${prefs}`));
sh(q(`sed -i 's|<int name="adid_reset_count" value="[0-9]*"|<int name="adid_reset_count" value="99"|' ${prefs}`));
console.log('cleared ->', JSON.stringify(read()));
sh('am force-stop com.google.android.gms');
sh('am force-stop com.android.vending');
sh('am startservice com.google.android.gms/.ads.identifier.service.AdvertisingIdService');
for (let i = 0; i < 10; i++) {
  setTimeout(() => {}, 0);
  const before = read();
  if (before && before !== '!1') return console.log('NEW:', before, 'after', i, 'polls');
  require('child_process').execFileSync('ping', ['-n', '3', '127.0.0.1'], { stdio: 'ignore' });
}
console.log('still empty:', JSON.stringify(read()));
