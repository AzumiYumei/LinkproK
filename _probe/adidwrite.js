const { execFileSync } = require('child_process');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 60000 }).trim();
const q = (s) => `su -c ${JSON.stringify(s)}`;
const prefs = '/data/data/com.google.android.gms/shared_prefs/adid_settings.xml';
const id = '11111111-2222-4333-8444-555555555555';

sh(q(`sed -i 's|<string name="adid_key">[^<]*</string>|<string name="adid_key">${id}</string>|' ${prefs}`));
console.log(sh(q(`cat ${prefs}`)));
sh('am force-stop com.google.android.gms');
console.log('pid after kill:', sh('pidof com.google.android.gms') || '(none)');
setTimeout(() => {
  console.log(sh(q(`cat ${prefs}`)));
}, 8000);
