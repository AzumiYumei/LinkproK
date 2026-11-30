const fs=require('fs');
const raw=fs.readFileSync('_probe2/import2.txt','utf8');
const l=raw.split(/\r?\n/).map(s=>s.trim()).filter(s=>s&&!s.startsWith('#'))[0];
console.log(JSON.stringify(l), l.split(/\s+/).length, JSON.stringify(l.split(/\s+/)));
