const fs = require('fs');
const f = process.argv[2];
const t = fs.readFileSync(f, 'utf8');
const wv = t.match(/class="android\.webkit\.WebView"[^>]*>/);
console.log('webview node:', wv ? wv[0].slice(0, 240) : 'none');
const texts = [...t.matchAll(/text="([^"]{1,80})"/g)].map((x) => x[1]).filter((s) => s.trim());
console.log('texts:', texts.slice(0, 25).join(' | '));
