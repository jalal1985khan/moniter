package local.v32monitor.android;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.*;
import android.text.InputType;
import android.view.*;
import android.view.inputmethod.*;
import android.widget.*;
import org.json.*;
import java.text.*;
import java.util.*;
import java.util.concurrent.*;

public final class MainActivity extends Activity {
    private static final int TEXT=0xffebf1f8, MUTED=0xffa4b3c5, BLUE=0xff82b4ff,
        PANEL=0xff192331, GOOD=0xff62d69e, BAD=0xffff9994;
    private final ExecutorService worker=Executors.newSingleThreadExecutor();
    private final Handler ui=new Handler(Looper.getMainLooper());
    private Phone phone;
    private ScrollView scroll;
    private LinearLayout root;

    private String token;

    private boolean busy;
    private int generation;
    private int dp(int v){return Math.round(v*getResources().getDisplayMetrics().density);}
    private GradientDrawable shape(int color,int border){
        GradientDrawable d=new GradientDrawable();
        d.setColor(color); d.setCornerRadius(dp(10)); d.setStroke(dp(1),border); return d;
    }
    private void add(LinearLayout parent,View child,int top,int height){
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-1,height);
        lp.topMargin=dp(top); parent.addView(child,lp);
    }
    private LinearLayout column(){
        LinearLayout box=new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL); return box;
    }
    private TextView text(LinearLayout box,String value,int size,int color,int top){
        TextView t=new TextView(this); t.setText(value); t.setTextSize(size); t.setTextColor(color);
        if(size>=20)t.setTypeface(Typeface.DEFAULT_BOLD);
        add(box,t,top,-2); return t;
    }
    private Button button(String label,boolean primary){
        Button b=new Button(this); b.setText(label); b.setAllCaps(false);
        b.setTextColor(primary?0xff10161e:BLUE); b.setTextSize(16);
        b.setBackground(shape(primary?BLUE:PANEL,primary?BLUE:0xff304258));
        add(root,b,16,dp(50));return b;
    }
    private EditText field(String name,boolean secret){
        TextView label=text(root,name,14,MUTED,20);
        EditText e=new EditText(this); e.setId(View.generateViewId()); label.setLabelFor(e.getId());
        e.setSaveEnabled(false); e.setSingleLine(true); e.setTextColor(TEXT);
        e.setInputType(InputType.TYPE_CLASS_TEXT|(secret?InputType.TYPE_TEXT_VARIATION_PASSWORD:InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS));
        e.setAutofillHints(secret?View.AUTOFILL_HINT_PASSWORD:View.AUTOFILL_HINT_USERNAME);
        e.setImeOptions(secret?EditorInfo.IME_ACTION_DONE:EditorInfo.IME_ACTION_NEXT);
        e.setBackground(shape(0xff0b1016,0xff384b62)); e.setPadding(dp(14),0,dp(12),0);
        add(root,e,6,dp(54)); return e;
    }
    @Override public void onCreate(Bundle saved){
        super.onCreate(saved);
        // Retire the old tunnel preferences. Account credentials stay in memory only.
        deleteSharedPreferences("v32-config");
        scroll=new ScrollView(this);
        scroll.setOnApplyWindowInsetsListener((v,i)->{
            v.setPadding(i.getSystemWindowInsetLeft(),i.getSystemWindowInsetTop(),i.getSystemWindowInsetRight(),i.getSystemWindowInsetBottom());
            return i;
        });
        root=column(); root.setPadding(dp(22),dp(24),dp(22),dp(32));
        scroll.addView(root); setContentView(scroll); signIn("");
    }
    private void signIn(String message){
        generation++; token=null; busy=false;  root.removeAllViews();
        ImageView logo=new ImageView(this);
        logo.setImageResource(R.drawable.gecko);
        root.addView(logo,dp(78),dp(78));
        text(root,getString(R.string.app_name),29,TEXT,14);
        text(root,"Sign in with your desktop account.",16,MUTED,8);
        EditText user=field("Username",false),pass=field("Password",true);
        Button go=button("Sign in",true);
        TextView feedback=text(root,message,14,BAD,14);
        feedback.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        text(root,"Gecko.v2 Build  ·  Android 1.0.8",12,MUTED,26);
        pass.setOnEditorActionListener((v,action,key)->{
            if(action!=EditorInfo.IME_ACTION_DONE)return false;
            go.performClick(); return true;
        });
        go.setOnClickListener(v->{
            if(busy)return;
            String name=user.getText().toString().trim().toLowerCase(Locale.ROOT);
            String password=pass.getText().toString();
            if(name.isEmpty()||password.isEmpty()){feedback.setText("Enter your username and password.");return;}
            pass.setText(""); go.setEnabled(false); go.setText("Signing in…"); busy=true; feedback.setText("");
            getSystemService(InputMethodManager.class).hideSoftInputFromWindow(pass.getWindowToken(),0);
            int id=generation;
            worker.execute(()->{
                try{
                    JSONObject auth=AccountApi.login(name,password); String access=auth.getString("token"), desktopId=auth.getString("deviceId");
                    ui.post(()->{if(id==generation){busy=false;token=access;dashboard(name,desktopId);}});
                } catch(Exception ex){
                    int code=ex instanceof AccountApi.Failure?((AccountApi.Failure)ex).status:0;
                    ui.post(()->{
                        if(id!=generation)return;
                        busy=false;go.setEnabled(true);go.setText("Sign in");
                        feedback.setText(code==401?"Check your username and password.":code==429?
                            "Too many attempts. Please wait before trying again.":"Cannot sign in. Check your connection and try again.");
                    });
                }
            });
        });
    }
    private void dashboard(String name,String desktopId){
        root.removeAllViews();
        String access=token;
        phone=new Phone(this,access,name,desktopId,()->{
            phone.dispose(); phone=null;
            setContentView(scroll); signIn("");
            worker.execute(()->{try{AccountApi.request("auth/logout",access,new JSONObject());}catch(Exception ignored){}});
        });
        setContentView(phone);
    }
    @Override protected void onActivityResult(int request,int result,android.content.Intent data){
        super.onActivityResult(request,result,data);
        if(request==32 && phone!=null)phone.export(result==RESULT_OK && data!=null?data.getData():null);
    }
    @Override public void onBackPressed(){
        if(phone!=null)phone.back(); else super.onBackPressed();
    }
    @Override protected void onResume(){super.onResume();if(phone!=null)phone.pause(false);}
    @Override protected void onPause(){if(phone!=null)phone.pause(true);super.onPause();}
    @Override protected void onDestroy(){generation++;token=null;if(phone!=null)phone.dispose();worker.shutdownNow();super.onDestroy();}
}
