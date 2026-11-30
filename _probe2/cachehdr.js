const T=require('../src/template'), net=require('../src/net');
const tpl=T.load('flickreels-ctv');
(async()=>{
 const id=T.pickIdentity(tpl);
 for (let i=0;i<3;i++){
  const req=T.build(tpl,{af_ip:'23.237.196.226',sub1:'cache-'+i,clickid:require('../src/device').uuidV4(),identity:id});
  const r=await net.request({url:req.url,proxy:net.parseProxy('http://127.0.0.1:17890'),timeout:20000,headers:req.headers});
  console.log(i, r.status, r.headers['x-cache'], r.headers['x-amz-cf-pop'], r.headers['age']||'-');
 }
})();
