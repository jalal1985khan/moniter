'use strict';
// Validate the complete instruction before touching the page. Never retry a leg.
function validBasket(basket) {
  const legs=basket?.legs;
  const player=n=>Number.isInteger(n)&&n>=8&&n<=11;
  if(basket?.kind==='split'){
    return Array.isArray(legs)&&legs.length>=2&&legs.length<=4&&basket.target===legs[0]?.number&&
      Number.isSafeInteger(basket.reserve)&&basket.reserve<=1e8&&
      legs.every(l=>player(l?.number)&&l.side==='back'&&Number.isSafeInteger(l.amount)&&l.amount>=100&&
        Number.isFinite(l.price)&&l.price>1&&l.price<1000)&&
      new Set(legs.map(l=>l.number)).size===legs.length&&legs.reduce((sum,l)=>sum+l.amount,0)===basket.reserve;
  }
  return player(basket?.target)&&Array.isArray(legs)&&legs.length>=1&&legs.length<=4&&
    legs.every(l=>player(l?.number)&&Number.isSafeInteger(l.amount)&&l.amount>0&&
      Number.isFinite(l.price)&&l.price>1&&l.price<1000&&
      (l.side==='back'?l.number===basket.target:l.side==='lay'&&l.number!==basket.target))&&
    new Set(legs.map(l=>l.number)).size===legs.length;
}
async function executeBasket(basket,place,checkpoint) {
  if(!validBasket(basket)) throw Error('Invalid backend combination.');
  const matched=[];
  for(const leg of basket.legs) {
    const result=await place(leg);
    if(!result.ok||!result.verified||result.receipt?.via!=='receipt table'||
       Number(result.detail?.odds)!==leg.price||result.player!==leg.number||result.amount!==leg.amount) {
      return {ok:false,matched,unconfirmed:!!(matched.length||result.unconfirmed||result.attempted||result.ok),
        skipped:result.skipped,error:result.error||'Combination receipt does not match. Check My Bet.'};
    }
    matched.push(leg);
    checkpoint(matched.slice());
  }
  return {ok:true,verified:true,matched};
}
module.exports={validBasket,executeBasket};
