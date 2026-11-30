const net=require('net'),fs=require('fs');
const LOG='D:\\project\\LinkproK\\_probe2\\tap.log';
const UP=parseInt(process.env.UPSTREAM_PORT||'7897',10);
fs.writeFileSync(LOG,`listening 8899 -> ${UP}\n`);
net.createServer(c=>{
  let buf=Buffer.alloc(0),up=null,dec=0;
  const on=d=>{
    buf=Buffer.concat([buf,d]);
    const i=buf.indexOf('\r\n');
    if(i<0||dec)return;
    dec=1;c.removeListener('data',on);
    fs.appendFileSync(LOG,new Date().toISOString()+' '+buf.slice(0,i).toString('latin1')+'\n');
    up=net.connect(UP,'127.0.0.1',()=>{up.write(buf);up.pipe(c);c.pipe(up);});
    up.on('error',e=>{fs.appendFileSync(LOG,'UPSTREAM_ERR '+e.code+'\n');c.destroy();});
  };
  c.on('data',on); c.on('error',()=>{});
}).listen(8899,'0.0.0.0');
