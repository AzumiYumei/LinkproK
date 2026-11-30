const { execFileSync } = require('child_process');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 120000 });
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const pkg = 'com.kwshortvideo.kalostv';
const dump = () => {
  try {
    return sh(`su -c ${JSON.stringify(`cat /data/data/${pkg}/shared_prefs/appsflyer-data.xml`)}`);
  } catch { return ''; }
};

(async () => {
  sh(`pm uninstall ${pkg}`);
  sleep(3000);
  sh('am start -a android.intent.action.VIEW -d "https://go.moboboost.com/d/12111254431" -p com.android.chrome');
  console.log('opened landing in Chrome');
  for (let i = 0; i < 6; i++) {
    sleep(6000);
    let t = '';
    try { t = sh(`dumpsys window | grep mCurrentFocus`); } catch {}
    console.log(i, t.trim().slice(0, 110));
  }
})();
