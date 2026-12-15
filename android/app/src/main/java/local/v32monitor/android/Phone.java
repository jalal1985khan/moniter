package local.v32monitor.android;

import android.app.Activity;
import android.net.Uri;
import android.webkit.*;
import android.widget.*;
import android.view.View;
import org.json.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.*;

final class Phone extends LinearLayout {
    private static final String ORIGIN="https://monitor.invalid/";
    private final WebView panel,game;
    private final ExecutorService pool=Executors.newFixedThreadPool(3);
    private final String token,device,reader,desktop,executor;
    private volatile String approval;
    private String currentKey;
    private void cancel(){
        approval=null;
        game.evaluateJavascript("if(window.__v32Order)window.__v32Order.cancelled=true",null);
    }
    private final Runnable logout;
    private volatile boolean closed,paused;
    private final Activity activity;
    private String asset(String file)throws IOException{
        try(InputStream in=getResources().getAssets().open(file)){
            ByteArrayOutputStream bytes=new ByteArrayOutputStream();
            byte[] b=new byte[8192]; int n;
            while((n=in.read(b))!=-1)bytes.write(b,0,n);
            return bytes.toString("UTF-8");
        }
    }
    private WebView view(){
        WebView w=new WebView(activity);
        w.setBackgroundColor(0xff10161e);
        WebSettings s=w.getSettings();
        // Keep the native WebView browser metadata without appending our app name.
        s.setAllowFileAccess(false);s.setAllowContentAccess(false);
        s.setJavaScriptEnabled(true);s.setDomStorageEnabled(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        w.setWebChromeClient(new WebChromeClient());
        return w;
    }
    private boolean allowed(Uri url){
        return "https".equals(url.getScheme()) && url.getHost()!=null &&
            !url.getHost().equalsIgnoreCase("monitor.invalid") && url.getUserInfo()==null;
    }
    Phone(Activity a,String access,String name,String desktopId,Runnable exit){
        super(a);desktop=desktopId;activity=a;token=access;logout=exit;
        String key=android.provider.Settings.Secure.getString(a.getContentResolver(),"android_id");
        device=UUID.nameUUIDFromBytes(("v32-mobile/"+name+"/"+key).getBytes(StandardCharsets.UTF_8)).toString();
        setOrientation(VERTICAL);
        setOnApplyWindowInsetsListener((v,i)->{
            setPadding(i.getSystemWindowInsetLeft(),i.getSystemWindowInsetTop(),i.getSystemWindowInsetRight(),i.getSystemWindowInsetBottom());
            return i;
        });
        try{
            executor=asset("execute.js").replace("/*CONTROLS*/",asset("game-controls.js"))
                .replace("/*CLICKER*/",asset("clicker.js"));
            reader=asset("read.js").replace("/*CAPTURE*/",asset("capture.js"));}
        catch(IOException e){throw new IllegalStateException(e);}
        panel=view();game=view();
        panel.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView w,WebResourceRequest req){
                return !req.getUrl().toString().startsWith(ORIGIN);
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView w,WebResourceRequest req){
                String u=req.getUrl().toString();
                if(u.startsWith(ORIGIN)&&u.substring(ORIGIN.length()).matches("[a-z-]+[.](html|css|js)")){
                    String file=u.substring(ORIGIN.length());
                    try{return new WebResourceResponse(file.endsWith(".js")?"application/javascript":
                        file.endsWith(".html")?"text/html":"text/css","UTF-8",a.getAssets().open(file));}
                    catch(IOException ignored){}
                }
                return new WebResourceResponse("text/plain","UTF-8",null);
            }
        });
        panel.addJavascriptInterface(new Bridge(),"Mobile");
        game.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView w,WebResourceRequest r){return !allowed(r.getUrl());}
        });
        game.getSettings().setUseWideViewPort(true);
        game.getSettings().setLoadWithOverviewMode(true);
        game.getSettings().setBuiltInZoomControls(true);
        game.getSettings().setDisplayZoomControls(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(game,true);
        addView(panel,new LayoutParams(-1,0,1));
        addView(game,new LayoutParams(-1,0,1));
        game.setVisibility(GONE);
        panel.loadUrl(ORIGIN+"index.html");
    }
    private int requestedHeight;
    private void fitPanel(){
        if(closed||game.getVisibility()!=VISIBLE)return;
        int available=getHeight()-getPaddingTop()-getPaddingBottom();
        if(available<=0)return;
        int height=Math.min(requestedHeight>0?requestedHeight:available/2,available*2/3);
        if(panel.getLayoutParams().height!=height)panel.setLayoutParams(new LayoutParams(-1,height));
    }
    @Override protected void onSizeChanged(int w,int h,int oldW,int oldH){
        super.onSizeChanged(w,h,oldW,oldH);
        post(this::fitPanel);
    }
    private void show(boolean live){
        if(!live)cancel();
        if(!live)panel.setLayoutParams(new LayoutParams(-1,0,1));
        game.setVisibility(live?VISIBLE:GONE);
        if(live)fitPanel();
    }
    private void reply(int id,Object result,String error){
        post(()->{if(!closed)panel.evaluateJavascript("window.reply("+id+","+JSONObject.quote(error)+","+result+")",null);});
    }
    final class Bridge {
        @JavascriptInterface public void resize(int pixels){
            post(()->{requestedHeight=pixels;fitPanel();});
        }
        @JavascriptInterface public String journal(){
            return activity.getSharedPreferences("receipts",0).getString(device,"{}");
        }
        @JavascriptInterface public boolean save(String json){
            return !closed&&json.length()<500000&&activity.getSharedPreferences("receipts",0)
                .edit().putString(device,json).commit();
        }
        @JavascriptInterface public String desktopId(){return desktop;}
        @JavascriptInterface public String deviceId(){return device;}
        @JavascriptInterface public void call(int id,String path,String data){
            if(closed)return;
            if(path.startsWith("@")){
                post(()->{
                    if(closed)return;
                    switch(path){
                    case "@alarm":
                        android.media.Ringtone tone=android.media.RingtoneManager.getRingtone(activity,
                            android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_NOTIFICATION));
                        if(tone!=null)tone.play();break;
                    case "@reconnect":
                        if(!paused)game.evaluateJavascript("(()=>{if(!window.__mobileSnapshot?.snap?.disconnected)return;"+
                            "const now=Date.now(),times=(window.__v32Reconnects||[]).filter(t=>now-t<3600000);"+
                            "if(times.length>=20||now-times.at(-1)<15000)return;"+
                            "const b=[...document.querySelectorAll('button,a,[role=button]')].find(b=>b.innerText.trim()==='Reconnect'&&b.getClientRects().length);"+
                            "if(b){window.__v32Reconnects=[...times,now];b.click()}})()",null);break;
                    case "@cancel":cancel();break;
                    case "@play":
                        try{
                            String claim=approval;
                            approval=null;
                            JSONObject order=new JSONObject(data), d=new JSONObject(claim==null?"{}":claim);
                            String url=game.getUrl();
                            if(paused||!activity.hasWindowFocus()||!game.isShown()||url==null||
                               !url.startsWith(order.getString("origin")+"/")||
                               !d.getBoolean("claimed")||!d.getBoolean("shouldBet")||
                               !d.getString("round").equals(order.getString("round"))||
                               d.getLong("expiresAt")!=order.getLong("expiresAt")||
                               d.getInt("cutoff")!=order.getInt("cutoff")||
                               d.getLong("expiresAt")<=System.currentTimeMillis())throw new IOException();
                            JSONArray legs=order.getJSONArray("legs");
                            if(d.has("basket")&&!d.isNull("basket")){
                                if(!d.getJSONObject("basket").getJSONArray("legs").toString().equals(legs.toString()))throw new IOException();
                            }else{
                                JSONObject leg=legs.getJSONObject(0);
                                if(legs.length()!=1||!leg.getString("side").equals(d.getString("side"))||
                                   leg.getInt("number")!=d.getInt("number")||leg.getDouble("amount")!=d.getDouble("amount")||
                                   leg.getDouble("price")!=d.getDouble("lay".equals(d.getString("side"))?"maximumOdds":"minimumOdds"))throw new IOException();
                            }
                            currentKey=UUID.randomUUID().toString();
                            game.evaluateJavascript(executor+"("+order+","+JSONObject.quote(currentKey)+")",
                                value->reply(id,null,"true".equals(value)?"":"No game response"));
                        }catch(Exception e){reply(id,null,"Approval expired or game changed");}
                        return;
                    case "@receipt":
                        game.evaluateJavascript("(()=>{const r=window.__v32Order;return r?.key==="+JSONObject.quote(currentKey)+
                            "?{finished:r.finished,verified:r.verified,submittedAt:r.submittedAt}:null})()",v->{
                            try{reply(id,new JSONObject(v),"");}
                            catch(Exception e){reply(id,null,"Game changed");}
                        });return;
                    case "@csv":
                        if(csv!=0){reply(id,null,"Export already open");return;}
                        csv=id;
                        activity.startActivityForResult(new android.content.Intent(android.content.Intent.ACTION_CREATE_DOCUMENT)
                            .addCategory(android.content.Intent.CATEGORY_OPENABLE).setType("text/csv")
                            .putExtra(android.content.Intent.EXTRA_TITLE,"Gecko.v2-rounds.csv"),32);return;
                    case "@logout": logout.run();return;
                    case "@open":
                        if(!allowed(Uri.parse(data))){reply(id,null,"Use an HTTPS game address.");return;}
                        game.loadUrl(data);break;
                    case "@hide":show(false);break;
                    case "@show":show(true);break;
                    case "@stop":show(false);game.stopLoading();game.loadUrl("about:blank");break;
                    case "@read":
                        if(paused){reply(id,null,"Paused");return;}
                        game.evaluateJavascript("window.__mobileOpen="+data.equals("yes")+";"+reader,value->{
                            try{reply(id,new JSONObject(value),"");}
                            catch(Exception e){reply(id,null,"Waiting for game data");}
                        });return;
                    default: reply(id,null,"Unsupported action");return;
                    }
                    reply(id,null,"");
                });return;
            }
            pool.execute(()->{
                try{
                    String endpoint=path.split("[?]",2)[0];
                    JSONObject body=data.isEmpty()?null:new JSONObject(data);
                    String routes=body==null?"settings|session|session/history|rounds|history/analytics|history/strategy-review|odds/exact|browser/observation|auto-click/lifecycle":
                        "settings|settings/session-limits|session/start|session/start-positions|session/end|session/balance|browser/capture|browser/observation|auto-click/decision|auto-click/execution|auto-click/review|practice/start|practice/stop";
                    if(!endpoint.matches(routes)||path.contains("#")||path.contains("\n"))throw new IOException();
                    JSONObject result=AccountApi.request(path,token,body);
                    if(endpoint.equals("auto-click/decision"))approval=result.toString();
                    reply(id,result,"");
                }catch(AccountApi.Failure e){
                    reply(id,null,"Server returned "+e.status+" for "+path.split("[?]",2)[0]);
                    if(e.status==401)post(()->{if(!closed)logout.run();});
                }catch(Exception e){reply(id,null,"Connection failed. Check your network and retry.");}
            });
        }
    }
    private int csv;
    void export(Uri uri){
        final int id=csv;csv=0;
        if(uri==null||id==0){reply(id,null,"");return;}
        pool.execute(()->{
            try(OutputStream out=activity.getContentResolver().openOutputStream(uri)){
                AccountApi.export(token,out);
                reply(id,null,"");
            }catch(Exception e){reply(id,null,"Could not save CSV.");}
        });
    }
    void back(){panel.evaluateJavascript("window.goBack()",null);}
    void pause(boolean value){
        paused=value;
        if(value){cancel();panel.evaluateJavascript("window.disarm?.()",null);game.onPause();panel.onPause();}else{game.onResume();panel.onResume();}
    }
    void dispose(){
        closed=true;pool.shutdownNow();removeAllViews();panel.destroy();game.destroy();
        CookieManager.getInstance().removeAllCookies(null);WebStorage.getInstance().deleteAllData();
    }
}
