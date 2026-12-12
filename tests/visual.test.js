const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const {recognize}=require('../lib/visual');
test('independent bitmap reading of a rendered four-player table',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  let image;
  const render=async (ranks,scale=1)=>{
    const data=await page.evaluate(({ranks,scale})=>{
      const canvas=document.createElement('canvas');
      canvas.width=800*scale;canvas.height=520*scale;
      const ctx=canvas.getContext('2d');
      ctx.scale(scale,scale);
      ctx.fillStyle='black';ctx.fillRect(0,0,800,520);
      ranks.forEach((rank,i)=>{
        const y=50+i*100;
        ctx.fillStyle='white'; ctx.fillRect(50,y,48,66);
        ctx.fillStyle=i%2?'red':'black';
        ctx.font='bold 30px Arial';ctx.fillText(String(rank),53,y+26);
        ctx.fillText('♠',53,y+58);
        ctx.fillStyle='#ffca36';ctx.font='bold 24px Arial';
        ctx.fillText(String((Number(rank)||({J:11,Q:12,K:13})[rank])+8+i),154,y-5);
      });
      const p=ctx.getImageData(0,0,canvas.width,canvas.height).data;
      for(let i=0;i<p.length;i+=4) [p[i],p[i+2]]=[p[i+2],p[i]];
      return btoa(Array.from({length:Math.ceil(p.length/8192)},(_,i)=>String.fromCharCode(...p.subarray(i*8192,(i+1)*8192))).join(''));
    },{ranks,scale});
    image={getSize:()=>({width:800*scale,height:520*scale}),isEmpty:()=>false,toBitmap:()=>Buffer.from(data,'base64')};
    return recognize(image.toBitmap(),800*scale,520*scale);
  };
  assert.deepEqual(await render([8,10,'J','Q']),[8,10,11,12].map((rank,i)=>({rank,total:8+i+rank})));
  assert.deepEqual(await render([6,7,9,'K']),[6,7,9,13].map((rank,i)=>({rank,total:8+i+rank})));
  const sample=require('../lib/visual-sampler').sampler(async()=>{});
  let reads=0, proof;
  const snap={round:'ROUND1',marketClosed:true};
  await sample(snap,'capture',async()=>{reads++;return image;},async()=>true,x=>{proof=x;});
  assert.equal(reads,2);
  assert.deepEqual(proof.players.map(x=>x.rank),[6,7,9,13]);
  const canceled=sample(snap,'capture',async()=>image,async()=>true,()=>assert.fail('stale frame'));
  sample({round:'NEXT'},'capture');
  await canceled;
  assert.equal(await render([]),null);
});

test('visual evidence cannot replace missing browser results or override conflicting receipts',()=>{
  const {validate,update,compare}=require('../backend/diagnostics/visual');
  const {reconcile}=require('../backend/diagnostics/reconciliation');
  const round='ROUND1', snapshot={round,marketClosed:true};
  const proof={round,at:5000,players:[8,10,11,12].map((rank,i)=>({rank,total:8+i+rank}))};
  const evidence=validate(proof,snapshot,5100);
  assert.equal(evidence.winner,11);
  assert.equal(validate(proof,snapshot,10000),null);
  assert.equal(validate(proof,{...snapshot,round:'OTHER'},5100),null);
  assert.equal(validate({...proof,players:proof.players.map(p=>({...p,total:17}))},snapshot,5100),null);
  const receipt={marketRound:round,observedAt:1000,number:11,side:'back'};
  const rows=[{n:10,t:6100,quote:{round}}];
  assert.equal(compare(evidence,[],155000).status,'missing-result');
  assert.equal(compare(evidence,rows,7000).status,'mismatch');
  assert.equal(reconcile(receipt,rows,7000,evidence).reviewReceipt,true);
  assert.equal(reconcile(receipt,[],156000,evidence).reviewReceipt,true);
  assert.equal(update([evidence],{...evidence,winner:10},rows,7000)[0].status,'conflicting-frames');
  const tie=validate({...proof,players:[8,10,13,12].map((rank,i)=>({rank,total:8+i+rank}))},snapshot,5100);
  assert.equal(compare(tie,rows,7000).status,'tie-unresolved');
});
