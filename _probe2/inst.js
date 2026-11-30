const r=require('../src/deviceRunner');
(async()=>{
  r.openStore('market://details?id=com.zyhwplatform.shortplay');
  const ok=await r.autoInstall('com.zyhwplatform.shortplay', 240000);
  console.log('installed', ok, r.installedStrict('com.zyhwplatform.shortplay'));
})();

