const fs=require('fs');
const src=fs.readFileSync('linkprok.js','utf8');
const start=src.indexOf('function parseIps');
const end=src.indexOf('\n}',start)+2;
const body=src.slice(start,end);
console.log(body);
const net=require('../src/net');
const path=require('path');
const f=new Function('fs','path','net', body+'; return parseIps;')(fs,path,net);
console.log(JSON.stringify(f('_probe2/import2.txt')));

