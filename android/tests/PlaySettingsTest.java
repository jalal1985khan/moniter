package local.v32monitor.android;

import org.json.*;

public class PlaySettingsTest {
    public static void main(String[] args) throws Exception {
        JSONObject original=new JSONObject().put("budget",100000).put("lossLimit",5000)
            .put("profitTarget",40000).put("timeLimitMin",0).put("autoClick",false)
            .put("autoClickAmountMode","auto").put("historyCommissionPct",2)
            .put("riskControls",new JSONObject().put("budget",true).put("lossLimit",true)
            .put("profitTarget",true).put("timeLimitMin",false).put("target2x",false).put("afterSettlement",true));
        JSONObject fixed=PlaySettings.update(original,true,"prediction",true,"1000","150",true,"2",true,2,"10","2");
        assert fixed.getInt("autoClickFixedAmount")==150;
        assert fixed.getBoolean("autoClick");
        assert !original.getBoolean("autoClick");
        assert fixed.getInt("autoClickRecoveryTarget")==2;
        assert fixed.getString("autoClickNumber").equals("prediction");
        assert fixed.getInt("autoClickSmartStreakTrigger")==2;
        assert PlaySettings.same(original.getJSONObject("riskControls"),fixed.getJSONObject("riskControls"));
        for(String key:PlaySettings.LIMITS)assert original.getInt(key)==fixed.getInt(key);
        JSONObject stale=new JSONObject(original.toString());
        assert PlaySettings.same(original,stale);
        stale.getJSONObject("riskControls").put("lossLimit",false);
        assert !PlaySettings.same(original,stale);
        JSONObject off=PlaySettings.update(fixed,false,"11",false,"1000","",true,"2",false,2,"10","0");
        assert off.isNull("autoClickFixedAmount")&&!off.getBoolean("autoClick");
        assert off.getInt("historyCommissionPct")==0;
        for(String amount:new String[]{"0","1500","10.5","","NaN"}){
            try{PlaySettings.update(fixed,true,"11",true,"1000",amount,true,"2",false,2,"10","0");throw new AssertionError(amount);}
            catch(IllegalArgumentException expected){}
        }
        System.out.println(fixed);
    }
}
