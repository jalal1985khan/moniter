'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createApi}=require('../backend/server');
const {releases}=require('../backend/downloads');

test('admin downloads are public and limited to available release files',async t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),'gecko-downloads-'));
  const api=createApi({}, {downloadDir:dir,jevShadow:false});
  t.after(()=>{api.close();fs.rmSync(dir,{recursive:true,force:true});});
  await new Promise(resolve=>api.listen(0,'127.0.0.1',resolve));
  const get=(path,method='GET')=>fetch('http://127.0.0.1:'+api.address().port+path,{method});
  const admin=async()=>(await get('/admin')).text();
  const empty=await admin();
  const drive='https://drive.google.com/drive/folders/1l0vqAVlBpIUckKw4K3XtRH953PsdlYpi?usp=drive_link';
  assert.ok(empty.includes('href="'+drive+'" target="_blank" rel="noopener noreferrer"'));
  assert.doesNotMatch(empty,/No builds are available|href="\/downloads\//);
  const [a,b,c]=releases;
  fs.writeFileSync(join(dir,'private.txt'),'private');
  fs.symlinkSync('private.txt',join(dir,b.file));
  fs.writeFileSync(join(dir,c.file),'');
  fs.writeFileSync(join(dir,a.file),'demo');
  const html=await admin();
  assert.ok(html.includes(drive));
  assert.match(html,/Admin sign-in[\s\S]*Download Gecko.v2 Build/);
  assert.equal(html.match(/href="\/downloads\//g).length,1);
  for(const name of ['private.txt',b.file,c.file,a.file+'.part','%2e%2e%2fprivate.txt']){
    assert.equal((await get('/downloads/'+name)).status,404);
  }
  const path='/downloads/'+a.file;
  const head=await get(path,'HEAD');
  assert.equal(head.headers.get('content-length'),'4');
  assert.equal(await head.text(),'');
  const download=await get(path);
  assert.equal(download.headers.get('content-disposition'),'attachment; filename="'+a.file+'"');
  assert.equal(await download.text(),'demo');
  assert.equal((await get('/gecko.png')).headers.get('content-type'),'image/png');
  assert.equal((await get('/v1/admin/users')).ok,false);
});
