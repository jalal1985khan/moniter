'use strict';
const {recognize}=require('./visual');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Sample independently of the five-second DOM heartbeat. Never upload a frame.
// A new round or capture invalidates all in-flight reads.
function sampler(wait=delay) {
  let key=null, epoch=0, running;
  return function sample(snapshot,captureId,capture,check,report) {
    const round=snapshot.round;
    const next=round && captureId && !snapshot.disconnected && (snapshot.marketClosed||snapshot.timer===0)
      ? captureId+'/'+round:null;
    if(next===key && running) return running;
    key=next;
    const start=++epoch;
    if(!key) {running=null;return;}
    running=(async()=>{
      let previous;
      for(let i=0;i<10;i++) {
        await wait(500);
        if(start!==epoch || !await check()) return;
        const image=await capture();
        if(start!==epoch || image.isEmpty() || !await check()) return;
        const native=image.getSize(), bitmap=image.toBitmap();
        const scale=Math.sqrt(bitmap.length/(4*native.width*native.height));
        const players=recognize(bitmap,Math.round(native.width*scale),Math.round(native.height*scale));
        if(start!==epoch) return;
        if(players && previous && JSON.stringify(players)===JSON.stringify(previous)) {
          await report({round,players,at:Date.now()});
          return;
        }
        previous=players;
      }
    })().finally(()=>{if(start===epoch) running=null;});
    return running;
  };
}
module.exports={sampler};
