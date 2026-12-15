'use strict';
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v32-privacy-'));
app.setPath('userData',dir);
const {configureBrowserPrivacy,withoutMonitor}=require('./browser-privacy');
const expected=withoutMonitor(app.userAgentFallback);
for(const name of ['V-32Monitor','V-32 Monitor','v32-monitor-desktop','V32Monitor']){
  assert.equal(withoutMonitor('Mozilla/5.0 '+name+'/1.0.19 Chrome/142 Electron/39'),'Mozilla/5.0 Chrome/142 Electron/39');
}
configureBrowserPrivacy(app);
const seen=[];
const server=require('node:http').createServer((req,res)=>{
  seen.push(req.headers);
  res.setHeader('Accept-CH','Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version');
  if(req.url==='/redirect'){res.writeHead(302,{Location:'/'});return res.end();}
  res.setHeader('Content-Type','text/html');
  res.end(req.url==='/'?'<iframe src="/frame"></iframe>':'ok');
});
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  for(const partition of [undefined,'persist:privacy-test']){
    const win=new BrowserWindow({show:false,webPreferences:{partition,sandbox:true,contextIsolation:true,nodeIntegration:false}});
    const wc=win.webContents;
    await wc.loadURL('http://127.0.0.1:'+server.address().port+'/redirect');
    const info=await wc.executeJavaScript(`(async()=>{
      await fetch('/resource');
      return [navigator.userAgent,frames[0].navigator.userAgent,navigator.appVersion,
        await navigator.userAgentData?.getHighEntropyValues(['fullVersionList','platformVersion'])];
    })()`);
    console.log(JSON.stringify(info));
    assert.deepEqual(info.slice(0,2),[expected,expected]);
    assert.doesNotMatch(JSON.stringify(info),/v-?32[ -]*monitor/i);
    win.destroy();
  }
  assert.ok(seen.length>=8);
  for(const h of seen){
    assert.equal(h['user-agent'],expected);
    assert.match(expected,/Chrome\/\d+/);
    assert.doesNotMatch(JSON.stringify(h),/v-?32[ -]*monitor/i);
  }
  console.log('Privacy checks passed for',seen.length,'requests');
}).catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
  server.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});app.exit(process.exitCode||0);
});
