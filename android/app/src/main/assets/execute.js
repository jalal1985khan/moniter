// Runs only in the game document. The Java bridge and account token are absent.
((order,key)=>{
  if(window.__v32Order?.key===key)return;
  const task=window.__v32Order={key,submittedAt:null,verified:0,finished:false};
  const waitMs=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const controls=(()=>{const module={};const require=()=>({setTimeout:waitMs});
    /*CONTROLS*/
    return locator;
  })();
  const {executeClick}=(()=>{const module={};
    /*CLICKER*/
    return module.exports;
  })();
  const active=()=>window.__v32Order===task&&!task.cancelled&&!document.hidden&&location.origin===order.origin;
  const left=()=>active()?Math.max(0,order.expiresAt-Date.now()):0;
  const frame={
    evaluate:async(fn,arg)=>{
      if(!active()||(!task.reading&&!left()))throw Error('Approval no longer valid');
      if(arg?.action==='click'&&task.submitting){
        if(!task.guard()||task.reading)throw Error('Submission cancelled');
        task.submittedAt??=Date.now();
        task.reading=true;
      }
      return fn(arg);
    },
    page:()=>({frames:()=>[frame],keyboard:{press:async()=>{}}}),
    locator:selector=>controls(frame.evaluate,{selector}),
    getByText:exactText=>controls(frame.evaluate,{selector:'body *',exactText}),
    waitForTimeout:waitMs
  };
  (async()=>{
    for(const leg of order.legs){
      const {number,side,price,amount}=leg;
      const check=()=>{
        const m=window.__v32ReadMarket?.();
        return left()>0&&m?.round===order.round&&m.open&&Number.isInteger(m.timer)&&
          m.timer>order.cutoff&&m.timer<=25&&m[side]?.[number]===price&&m[side==='lay'?'back':'lay']?.[number]!==price;
      };
      task.submitting=false;task.reading=false;
      if(!check())break;
      const result=await executeClick(frame,number,amount,{
        odds:{[side]:{[number]:price}},side,strictReceipt:true,expectedRound:order.round,
        minimumOdds:side==='back'?price:null,maximumOdds:side==='lay'?price:null,
        cutoff:order.cutoff,submissionTimeLeft:left,
        beforeSubmit(){
          const stakeInputs=[...document.querySelectorAll('input')].filter(el=>
            el.getClientRects().length&&el.matches('#stakeInput,input[type=number],input[placeholder*="stake" i],input[placeholder*="amount" i],input[name*="stake" i],input[name*="amount" i],input.stake,input.amount'));
          if(!check()||stakeInputs.length!==1||Number(stakeInputs[0].value.replace(/,/g,''))!==amount)
            throw Error('Market or stake changed');
          task.submitting=true;task.guard=check;
        }
      });
      if(!result.verified||!result.ok||result.receipt?.via!=='receipt table'||
         result.player!==number||result.amount!==amount||Number(result.detail?.odds)!==price)break;
      task.verified++;
    }
  })().catch(()=>{}).finally(()=>{task.finished=true;});
  return true;
})
