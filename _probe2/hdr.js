const T=require('../src/template'), net=require('../src/net');
const tpl=T.load('flickreels-ctv');
(async()=>{
 const id=T.pickIdentity(tpl);
 const req=T.build(tpl,{af_ip:'13.208.181.139',sub1:'hdr-test',clickid:'11111111-1111-4111-8111-111111111111',identity:id});
 const r=await net.request({url:req.url,proxy:net.parseProxy('http://127.0.0.1:17890'),timeout:20000,headers:req.headers});
 console.log('status',r.status); console.log(JSON.stringify(r.headers,null,1)); console.log('body',JSON.stringify(r.body));
})();
