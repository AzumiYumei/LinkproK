const { execFileSync } = require('child_process');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 90000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;
const prefs = '/data/data/com.google.android.gms/shared_prefs/adid_settings.xml';
const gaid = () => {
  try {
    const m = sh(q(`cat ${prefs}`)).match(/adid_key">([0-9a-f-]{36})</i);
    return m ? m[1] : null;
  } catch { return null; }
};
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

console.log('start', gaid());
// bump reset counter too, then bounce gms
sh(q(`sed -i 's|<int name="adid_reset_count" value="[0-9]*"|<int name="adid_reset_count" value="99"|' ${prefs}`));
sh('am force-stop com.google.android.gms');
sleep(2000);
sh('am startservice -n com.google.android.gms/.ads.identifier.service.AdvertisingIdService');
sleep(4000);
console.log('after startservice', gaid());
// ask something that binds AdvertisingIdClient
sh('am start -a android.intent.action.VIEW -d "market://details?id=com.kwshortvideo.kalostv" -p com.android.vending');
for (let i = 0; i < 6; i++) { sleep(4000); console.log(i, gaid()); }
