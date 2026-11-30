const { execFileSync } = require('child_process');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 180000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;
// grep the whole chrome cache for the middle page's ip field pattern
try {
  const out = sh(q('grep -a -r -o "\\"ip\\":\\"[0-9.]*\\"" /data/data/com.android.chrome/cache 2>/dev/null | head -5'));
  console.log('ip field hits:', out.trim() || '(none)');
} catch (e) { console.log('err1', e.message.slice(0, 100)); }
try {
  const t = sh(q('grep -a -r -o "web_sign" /data/data/com.android.chrome/cache 2>/dev/null | head -3'));
  console.log('web_sign hits:', t.trim() || '(none)');
} catch (e) { console.log('err2', e.message.slice(0, 100)); }
