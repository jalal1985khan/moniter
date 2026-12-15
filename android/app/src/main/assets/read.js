(() => {
  const frames = [];
  function inspect(w) {
    try {
      if (!w.document.body || frames.length >= 30) return;
      if (!w.__v32Capture) {
        w.__v32EmbeddedReader = true;
        w.__v32Report = snap => { w.__mobileSnapshot = {snap,at:Date.now()} };
        const run = function(window,document){
          /*CAPTURE*/
        };
        run(w,w.document);
      }
      const r = w.__mobileSnapshot;
      frames.push(r && Date.now()-r.at < 6000 ? r : null);
      for(let i=0;i<w.frames.length;i++) inspect(w.frames[i]);
    } catch {}
  }
  if(window.__mobileOpen && /(^|[.])broplay247[.]com$/i.test(location.hostname) &&
     location.pathname.startsWith('/virtual-games')&& Date.now()-(window.__tileAt||0)>20000){
    const tile=document.querySelector('img[alt="VR 32 Cards"][src*="/mac88/"]');
    if(tile?.getClientRects().length){window.__tileAt=Date.now();tile.click();}
  }
  inspect(window);
  const best=frames.filter(Boolean).sort((a,b)=>(b.snap.results?.length||0)-(a.snap.results?.length||0))[0];
  if(!best?.snap.round || !best.snap.results?.length) return {};
  const {round,results,balance,odds,timer,marketClosed,disconnected}=best.snap;
  return {canExecute:best===frames[0],observedAt:best.at,snapshot:{round,results,balance:balance??frames[0]?.snap.balance,odds,timer,marketClosed,disconnected}};
})()
