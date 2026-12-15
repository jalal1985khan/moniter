package local.v32monitor.android;

import java.net.*;
import java.io.*;
import java.security.cert.Certificate;
import javax.net.ssl.HttpsURLConnection;

// Use a fake HTTPS connection so no credentials or test requests leave the JVM.
public final class PrivacyTest {
    static int checked;
    static class Local extends HttpsURLConnection {
        Local(URL url){super(url);}
        public void connect(){}
        public void disconnect(){}
        public boolean usingProxy(){return false;}
        public String getCipherSuite(){return "";}
        public Certificate[] getLocalCertificates(){return null;}
        public Certificate[] getServerCertificates(){return null;}
        public int getResponseCode(){
            if(!"Browser".equals(getRequestProperty("User-Agent")))throw new AssertionError("Unexpected agent");
            checked++;
            return 200;
        }
        public InputStream getInputStream(){return new ByteArrayInputStream("{}".getBytes());}
        public OutputStream getOutputStream(){return new ByteArrayOutputStream();}
    }
    public static void main(String[] args)throws Exception{
        URL.setURLStreamHandlerFactory(protocol->"https".equals(protocol)?new URLStreamHandler(){
            protected URLConnection openConnection(URL url){return new Local(url);}
        }:null);
        AccountApi.request("settings",null,null);
        AccountApi.export("fixture",new ByteArrayOutputStream());
        if(checked!=2)throw new AssertionError("Missing requests");
        System.out.println("Account and export user agents verified");
    }
}
