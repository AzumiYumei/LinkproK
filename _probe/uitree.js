const fs = require('fs');
const x = fs.readFileSync(process.argv[2], 'utf8');
const re = /<node[^>]*?text="([^"]*)"[^>]*?bounds="([^"]+)"/g;
let m;
while ((m = re.exec(x))) if (m[1] && m[1].trim()) console.log(JSON.stringify(m[1]), m[2]);
