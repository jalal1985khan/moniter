const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {pathToFileURL}=require('node:url');
const {createStore}=require('../lib/store');
const {ledger}=require('../lib/confirmed-bets');
const session={active:true,remoteId:'A'};
const at=new Date(2026,11,13,9,21,17).getTime();
function sample(store){
  const book=ledger(store);
  book.record(session,'ROUND1',{side:'back',number:11,amount:20,price:2.08},at);
  book.record(session,'ROUND1',{side:'lay',number:9,amount:10,price:6.45},at+1000);
  return book;
}
test('local confirmed receipts survive restart and separate rounds and sessions',t=>{
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'v32-ledger-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  assert.equal(ledger(createStore(dir)).summary(null,null).active,false);
  sample(createStore(dir));
  const book=ledger(createStore(dir));
  const view=book.summary(session,'ROUND1');
  assert.deepEqual(view.back,{count:1,amount:20});
  assert.deepEqual(view.lay,{count:1,amount:10,liability:54.5});
  assert.equal(view.current.length,2);
  assert.equal(book.summary(session,'ROUND2').current.length,0);
  assert.equal(book.summary({...session,remoteId:'B'},'ROUND1').back.count,0);
  assert.equal(book.page().rows[0].at,at+1000);
  for(let i=0;i<40;i++)book.record(session,'R'+i,{side:'lay',number:8,amount:5,price:10});
  assert.equal(book.page(40).rows.length,2);
  assert.equal(book.page().lay.amount,210);
  assert.equal(sample({appendConfirmed(){throw Error('disk full')}}).page().saveFailed,true);
});
test('desktop shows verified sides in the live strip and dated history',async t=>{
  const browser=await require('playwright-core').chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:760,height:620}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const book=sample({appendConfirmed(){}});
  book.record(session,'ROUND1',{side:'lay',number:8,amount:10,price:13.7},at+2000);
  book.record(session,'ROUND1',{side:'lay',number:10,amount:10,price:3.45},at+3000);
  await page.addInitScript(data=>{
    const callbacks=[];
    window.desktop={onState:f=>callbacks.push(f),input:async()=>{},onPreview(){},confirmedPage:async()=>data,historyQuery:async()=>({ok:true,data:{items:[],total:0}})};
    window.pushFixture=s=>callbacks.forEach(f=>f(s));
  },book.page());
  await page.goto(pathToFileURL(require.resolve('../desktop/live.html')).href);
  const emit=round=>page.evaluate(confirmed=>window.pushFixture({confirmed,capture:{status:'live'},values:[],activity:{backend:true}}),book.summary(session,round));
  await emit('ROUND1'); assert.deepEqual(errors,[]);
  const panel=page.locator('#positions');
  assert.match(await panel.innerText(),/Back P11 ₹20.*Lay P9 ₹10/);
  assert.ok(await panel.evaluate(el=>el.getBoundingClientRect().bottom<=58 && el.scrollWidth<=el.clientWidth));
  assert.match(await panel.innerText(),/Lay 3 · ₹30/);
  assert.match(await panel.innerText(),/13 Dec 2026/);
  if(process.env.V32_PREVIEW_DIR) await panel.screenshot({path:process.env.V32_PREVIEW_DIR+'/overlay.png'});
  await emit('ROUND2');
  assert.match(await panel.innerText(),/No confirmed bets/);
  assert.doesNotMatch(await panel.innerText(),/P11/);
  await page.goto(pathToFileURL(require.resolve('../desktop/history.html')).href);
  await page.evaluate(()=>window.pushFixture({confirmedCount:4,values:[],total:0}));
  await page.waitForSelector('#confirmedRows tr',{timeout:3000});
  assert.match(await page.locator('#confirmedRows').innerText(),/13 Dec 2026.*09:21:18.*Lay.*P9.*54.50/);
  if(process.env.V32_PREVIEW_DIR){
    await page.setViewportSize({width:1000,height:620});
    await page.locator('[aria-labelledby="betsH"]').screenshot({path:process.env.V32_PREVIEW_DIR+'/history.png'});
  }
  assert.deepEqual(errors,[]);
});
