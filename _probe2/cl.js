const c=require('../src/closer');
(async()=>{
 const o=await c.closeLoop({pkg:'com.zyhwplatform.shortplay',organic:true,settle:35,readFor:120,installTimeout:300});
 console.log(JSON.stringify({installed:o.installed,error:o.error,verdict:o.verdict}));
})();
