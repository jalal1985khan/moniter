package local.v32monitor.android;

import org.json.JSONObject;
import java.io.*;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;

final class AccountApi {
    static final String USER_AGENT="Browser";
    private static final String BASE="https://api.pokemonplay.space/v1/";
    static final class Failure extends IOException {
        final int status;
        Failure(int code){ status=code; }
    }
    static JSONObject request(String path, String token, JSONObject body) throws Exception {
        HttpsURLConnection c=(HttpsURLConnection)new URL(BASE+path).openConnection();
        c.setRequestProperty("User-Agent",USER_AGENT);
        try {
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setConnectTimeout(8000);
            c.setReadTimeout(8000);
            c.setRequestProperty("Accept","application/json");
            if(token!=null) c.setRequestProperty("Authorization","Bearer "+token);
            if(body!=null){
                c.setRequestMethod("POST");
                c.setRequestProperty("Content-Type","application/json");
                c.setDoOutput(true);
                byte[] bytes=body.toString().getBytes(StandardCharsets.UTF_8);
                c.setFixedLengthStreamingMode(bytes.length);
                try(OutputStream out=c.getOutputStream()){ out.write(bytes); }
            }
            int status=c.getResponseCode();
            if(status<200||status>=300) throw new Failure(status);
            try(InputStream in=c.getInputStream()){
                ByteArrayOutputStream data=new ByteArrayOutputStream();
                byte[] buf=new byte[8192];
                int count;
                while((count=in.read(buf))!=-1){
                    if(data.size()+count>2000000) throw new IOException("Response too large");
                    data.write(buf,0,count);
                }
                return new JSONObject(data.toString("UTF-8"));
            }
        } finally { c.disconnect(); }
    }
    static void export(String token,OutputStream out)throws Exception{
        HttpsURLConnection c=(HttpsURLConnection)new URL(BASE+"rounds.csv").openConnection();
        c.setRequestProperty("User-Agent",USER_AGENT);
        try{
            c.setInstanceFollowRedirects(false);c.setUseCaches(false);
            c.setConnectTimeout(8000);c.setReadTimeout(20000);
            c.setRequestProperty("Authorization","Bearer "+token);
            if(c.getResponseCode()!=200)throw new IOException();
            try(InputStream in=c.getInputStream()){
                byte[] buf=new byte[8192];int n;
                while((n=in.read(buf))!=-1)out.write(buf,0,n);
            }
        }finally{c.disconnect();}
    }
    static JSONObject login(String user,String password) throws Exception {
        JSONObject result=request("auth/login",null,new JSONObject().put("username",user).put("password",password));
        String token=result.getString("token");
        if(!token.matches("[a-f0-9]{64}")) throw new IOException("Invalid login response");
        for(String key:new String[]{"deviceId","accountId"})
            if(!result.getString(key).matches("(?i)[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}"))
                throw new IOException("Invalid account response");
        return result;
    }
}
