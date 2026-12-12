'use strict';
// Compare normalized ink density against locally rendered glyph samples.
const masks=require('./glyphs');
const codes={J:11,Q:12,K:13};
function recognize(pixels,width,height) {
  if (!Number.isInteger(width)||!Number.isInteger(height)||width<60||height<90||
      width*height>5000000||pixels.length!==width*height*4) return null;
  // Electron NativeImage bitmaps are BGRA on little endian hosts.
  const limit=Math.floor(width*0.55), size=limit*height;
  const white=new Uint8Array(size), yellow=new Uint8Array(size);
  for(let y=0;y<height;y++) for(let x=0;x<limit;x++) {
    const i=(y*width+x)*4, b=pixels[i],g=pixels[i+1],r=pixels[i+2];
    white[y*limit+x]=r>180 && g>180 && b>180;
    yellow[y*limit+x]=r>145 && g>105 && b<g*0.69 && r>=g*0.9;
  }
  // Connected white rectangles. Ignore other controls unless four equally
  // spaced rectangles share a left edge, size and adjacent yellow score.
  const stack=new Int32Array(size), cards=[];
  for(let j=0;j<size;j++) {
    if(white[j]!==1) continue;
    let l=limit,r=0,t=height,b=0,count=0,top=0;
    stack[top++]=j; white[j]=2;
    while(top){
      const k=stack[--top],x=k%limit,y=(k-x)/limit;
      count++;l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);
      for(const a of [k-1,k+1,k-limit,k+limit]) {
        if(white[a]===1 && Math.abs(a%limit-x)<=1){stack[top++]=a;white[a]=2;}
      }
    }
    const w=r-l+1,h=b-t+1;
    if(w>=12 && h>=20 && h<=height/4 && w/h>0.55 && w/h<0.91 && count>w*h*0.38)
      cards.push({l,t,w,h});
  }
  if(cards.length>100) return null;
  function glyph(points,alphabet) {
    if(points.length<5) return null;
    let a=limit,b=height,c=0,d=0;
    for(const [x,y] of points){a=Math.min(a,x);b=Math.min(b,y);c=Math.max(c,x);d=Math.max(d,y);}
    const w=c-a+1,h=d-b+1;
    if(h<5) return null;
    const bins=Array(80).fill(0);
    for(const [x,y] of points) bins[Math.floor((y-b)*10/h)*8+Math.floor((x-a)*8/w)]++;
    const density=bins.map(n=>Math.min(9,Math.round(n*720/(w*h))));
    const scores=Array.from(alphabet,key=>{
      const distance=Math.min(...masks[key].map(template=>{
        let sum=0;
        for(let i=0;i<80;i++) sum+=Math.abs(density[i]-(template.charCodeAt(i)-48));
        return sum/720;
      }));
      return {key,distance};
    }).sort((u,v)=>u.distance-v.distance);
    return scores[0].distance<0.21 && scores[1].distance-scores[0].distance>0.012?scores[0].key:null;
  }
  function pair(points) {
    if(!points.length) return null;
    const xs=points.map(p=>p[0]), left=Math.min(...xs),right=Math.max(...xs);
    let mid=(left+right)/2;
    const blanks=[];
    for(let x=left+1;x<right;x++) if(!xs.includes(x)) blanks.push(x);
    if(blanks.length) mid=blanks.sort((a,b)=>Math.abs(a-mid)-Math.abs(b-mid))[0];
    const digits=[points.filter(p=>p[0]<=mid),points.filter(p=>p[0]>mid)]
      .map(group=>glyph(group,'0123456789'));
    return digits.every(Boolean)?Number(digits.join('')):null;
  }
  function read({l,t,w,h}) {
    const ink=[],score=[];
    for(let y=t+1;y<t+h*0.49;y++) for(let x=l+1;x<l+w-1;x++)
      if(!white[y*limit+x]) ink.push([x,y]);
    for(let y=Math.max(0,t-Math.round(h*0.46));y<t;y++)
      for(let x=l+Math.floor(w*1.65);x<Math.min(limit,l+w*3.4);x++)
        if(yellow[y*limit+x]) score.push([x,y]);
    const char=glyph(ink,'6789JQK');
    const rank=pair(ink)===10?10:codes[char]||Number(char);
    const total=pair(score);
    if(!rank||!total) return null;
    return {rank,total};
  }
  for(const first of cards) {
    const {l,t,h,w}=first;
    const aligned=cards.filter(c=>Math.abs(c.l-l)<w*0.2 && Math.abs(c.h-h)<h*0.15 && c.t>=t);
    if(aligned.length<4) continue;
    const values=aligned.slice(0,4);
    if(values.some((c,i)=>Math.abs(c.t-t-1.53*i*h)>h*0.35)) continue;
    const players=values.map(read);
    if(players.every(Boolean)) return players;
  }
  return null;
}
module.exports={recognize};
