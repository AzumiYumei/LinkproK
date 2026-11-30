const T=require('../src/template'), net=require('../src/net');
const tpl=T.load('flickreels-ctv');
(async()=>{
 const id=T.pickIdentity(tpl);
 const req=T.build(tpl,{af_ip:'23.237.196.226',sub1:'same-url',clickid:'aaaaaaaa-1111-4111-8111-111111111111',identity:id});
 for (let i=0;i<2;i++){
  const r=await net.request({url:req.url,proxy:net.parseProxy('http://127.0.0.1:17890'),timeout:20000,headers:req.headers});
  console.log(i, r.status, r.headers['x-cache'], r.headers['age']||'-', r.headers['x-amz-cf-pop']);
 }
})();
