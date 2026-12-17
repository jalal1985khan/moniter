// Run with Electron. The only page is a local fixture, with no order controls.
const {app,BaseWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const assert=require('node:assert/strict');
const {createEmbedded}=require('./embedded');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gecko-clock-'));
app.setPath('userData',dir);
app.setPath('sessionData',dir);
const server=require('node:http').createServer((req,res)=>{
  res.writeHead(200,{'Content-Type':'text/html'});
  res.end(`<div>Round ID: CLOCK123</div><div id="timer">19</div>
    <div>Last Result</div><div><b>8</b><b>10</b><b>9</b><b>11</b><b>10</b></div>
    <script>let seconds=19;window.changed={};
    setInterval(()=>{seconds--;changed[seconds]=Date.now();document.getElementById('timer').textContent=seconds},1000)</script>`);
});
app.whenReady().then(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const win=new BaseWindow({show:false});
  const ticks=[];
  const view=createEmbedded(path.join(__dirname,'../lib/capture.js'),(snapshot,frame,at)=>{
    ticks.push({timer:snapshot.timer,at,received:Date.now()});
  },()=>{},'demo-clock');
  win.contentView.addChildView(view.view);
  view.view.setBounds({x:0,y:0,width:600,height:400});
  await view.open('http://127.0.0.1:'+server.address().port);
  await new Promise(resolve=>setTimeout(resolve,5800));
  const changes=await view.view.webContents.executeJavaScript('window.changed');
  const measured=ticks.filter(t=>t.timer<=18&&t.timer>=14);
  assert.deepEqual(measured.map(t=>t.timer),[18,17,16,15,14]);
  const durations=measured.map(t=>{
    assert.ok(changes[t.timer]<=t.at&&t.at<=t.received);
    return t.received-changes[t.timer];
  });
  console.log('DOM change to desktop report in milliseconds',durations);
  view.destroy();win.destroy();
}).catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
  server.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});app.exit(process.exitCode||0);
});
