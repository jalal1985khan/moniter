const {chromium}=require('playwright-core');
const fs=require('node:fs'),assert=require('node:assert/strict');
const read=file=>fs.readFileSync(__dirname+'/../app/'+file,'utf8');
const run=read('src/main/assets/execute.js')
 .replace('/*CONTROLS*/',()=>read('build/generated/screens/game-controls.js'))
 .replace('/*CLICKER*/',()=>read('build/generated/screens/clicker.js'));
(async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
 const p=await browser.newPage();
 await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:`
 <table><tr><td>Player 11</td><td><button onclick="chosen='back'">2.1</button></td><td><button onclick="chosen='lay'">2.2</button></td></tr></table>
 <input id="stakeInput" placeholder="Stake" type="number"><button id="placeBetBtn">Place Bet</button>
 <section><h2>My Bet</h2><table><tbody id="bets"></tbody></table></section>
 <script>
 let chosen;
 window.count=0;
 window.__v32ReadMarket=()=>({round:'round1',timer:13,open:true,back:{11:2.1},lay:{11:2.2}});
 placeBetBtn.onclick=()=>{count++;bets.innerHTML+='<tr class="'+chosen+'"><td>Player 11</td><td>'+(chosen==='back'?2.1:2.2)+'</td><td>'+stakeInput.value+'</td></tr>'};
 </script>`}));
 await p.goto('https://game.invalid/');
 const test=async(key,side,override={},expected=0)=>{
   const order={round:'round1',origin:'https://game.invalid',expiresAt:Date.now()+3000,cutoff:5,legs:[{number:11,amount:100,side,price:side==='back'?2.1:2.2}],...override};
   const before=await p.evaluate(()=>count);
   await p.evaluate(run+'('+JSON.stringify(order)+',"'+key+'")');
   await p.waitForFunction(()=>window.__v32Order.finished,null,{timeout:9000});
   assert.deepEqual(await p.evaluate(()=>[count,window.__v32Order.verified]),[before+expected,key==="lay"?1:expected],key);
 };
 await test('expired','back',{expiresAt:Date.now()-1});
 await test('cutoff','lay',{cutoff:13});
 await test('wrong-round','back',{round:'round2'});
 await test('wrong-origin','lay',{origin:'https://other.invalid'});
 await test('back','back',{},1);
 await test('lay','lay',{},1);
 await test('lay','lay');
 const reader=read('src/main/assets/read.js').replace('/*CAPTURE*/',()=>read('build/generated/screens/capture.js'));
 await p.setContent('<p>Round ID: 1234567</p><p>Balance: 5000</p><div class="timer">12</div><section><h2>Last Result</h2><div>'+[8,9,10,11,10,8,9,10,8,11].map(n=>'<span>'+n+'</span>').join('')+'</div></section>');
 await p.evaluate(reader);
 await p.waitForTimeout(500);
 const r=await p.evaluate(reader);
 assert.equal(r.snapshot?.round,'1234567');assert.equal(r.snapshot.balance,5000);assert.equal(r.canExecute,true);
 console.log('Synthetic Back, Lay, duplicate, timing, origin and round checks passed.');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
