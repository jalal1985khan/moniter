package local.v32monitor.android;

import org.json.*;
import java.util.*;

final class PlaySettings {
    static final List<String> TARGETS=Arrays.asList("auto","prediction","8","9","10","11");
    static final String[] LIMITS={"budget","lossLimit","profitTarget","timeLimitMin"};
    static double number(String raw,String label,double min,double max,boolean integer) {
        double value;
        try {value=Double.parseDouble(raw.trim());} catch(NumberFormatException e){value=Double.NaN;}
        if(!Double.isFinite(value)||value<min||value>max||(integer&&value!=Math.floor(value)))
            throw new IllegalArgumentException("Check "+label+".");
        return value;
    }
    static JSONObject update(JSONObject original,boolean enabled,String target,boolean fixed,
            String cap,String stake,boolean pause,String hits,boolean streak,int trigger,String multiplier,
            String fee) throws JSONException {
        JSONObject s=new JSONObject(original.toString());
        s.remove("resetRecovery");
        if(!TARGETS.contains(target))throw new IllegalArgumentException("Select a target.");
        for(String key:LIMITS) if(s.isNull(key))s.put(key,0);
        double maximum=cap.trim().isEmpty()&&!enabled&&!fixed?0:number(cap,"maximum per round",1,100000000,false);
        s.put("autoClick",enabled).put("autoClickNumber",target)
            .put("autoClickAmountMode",fixed?"fixed":"auto").put("autoClickAmount",maximum)
            .put("autoClickFixedAmount",fixed?number(stake,"fixed stake within the round maximum",1,maximum,true):JSONObject.NULL)
            .put("autoClickPauseAfterLoss",pause)
            .put("autoClickRecoveryTarget",pause?(int)number(hits,"prediction hits (1–100)",1,100,true):original.optInt("autoClickRecoveryTarget",2))
            .put("autoClickSmartStreak",streak)
            .put("autoClickSmartStreakTrigger",trigger)
            .put("autoClickSmartStreakMult",streak&&!fixed?number(multiplier,"multiplier",1,100000000,false):original.optDouble("autoClickSmartStreakMult",10))
            .put("historyCommissionPct",fee.trim().isEmpty()?JSONObject.NULL:number(fee,"exchange fee (0–100%)",0,100,false));
        return s;
    }
    static boolean same(JSONObject a,JSONObject b){
        if(a.length()!=b.length())return false;
        for(Iterator<String> keys=a.keys();keys.hasNext();){
            String k=keys.next();
            if(!b.has(k))return false;
            Object x=a.opt(k),y=b.opt(k);
            if(x instanceof JSONObject && y instanceof JSONObject){
                if(!same((JSONObject)x,(JSONObject)y))return false;
            }else if(x instanceof Number && y instanceof Number){
                if(((Number)x).doubleValue()!=((Number)y).doubleValue())return false;
            }else if(!String.valueOf(x).equals(String.valueOf(y)))return false;
        }
        return true;
    }
}
