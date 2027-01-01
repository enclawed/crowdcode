package com.enclawed.crowdcode;

import android.os.Build;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** Pairing with a computer found on the network: the 6-digit code exchange. Blocking; call off the main thread. */
public final class PairClient {
    private final String base;
    private final String fingerprint;

    public PairClient(String base, String fingerprint) {
        this.base = base;
        this.fingerprint = fingerprint;
    }

    /** What the computer answered to a pairing request. */
    public static final class Request {
        public final String rid;
        public final String name;
        public final String check;

        Request(String rid, String name, String check) {
            this.rid = rid;
            this.name = name;
            this.check = check;
        }
    }

    /** A refusal or failure with a sentence the person can read. */
    public static final class Failed extends Exception {
        public final boolean refused;

        Failed(String message, boolean refused) {
            super(message);
            this.refused = refused;
        }
    }

    public Request request() throws Failed {
        JSONObject body = new JSONObject();
        try {
            body.put("device", Build.MODEL == null ? "Android" : Build.MODEL);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
        JSONObject r = post("/api/pair/request", body);
        String rid = r.optString("rid", "");
        if (rid.isEmpty()) {
            throw new Failed("The computer did not start pairing.", false);
        }
        return new Request(rid, r.optString("name", ""), r.optString("check", ""));
    }

    /** Returns the sign-in token. */
    public String confirm(String rid, String code) throws Failed {
        JSONObject body = new JSONObject();
        try {
            body.put("rid", rid).put("code", code);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
        JSONObject r = post("/api/pair/confirm", body);
        String token = r.optString("token", "");
        if (token.isEmpty()) {
            throw new Failed("The computer did not send a sign-in token.", false);
        }
        return token;
    }

    private JSONObject post(String path, JSONObject body) throws Failed {
        HttpsURLConnection conn = null;
        try {
            conn = (HttpsURLConnection) new URL(base + path).openConnection();
            PinnedTls.apply(conn, fingerprint);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(15000);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("X-CrowdCode", "1");
            conn.setDoOutput(true);
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(bytes);
            }
            int status = conn.getResponseCode();
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String text = in == null ? "" : read(in);
            JSONObject json;
            try {
                json = text.isEmpty() ? new JSONObject() : new JSONObject(text);
            } catch (Exception e) {
                json = new JSONObject();
            }
            if (status == 200) {
                return json;
            }
            String error = json.optString("error", "");
            if (status == 403) {
                throw new Failed(error.isEmpty() ? "The computer refused the code." : error, true);
            }
            if (status == 404) {
                throw new Failed("This computer's CrowdCode™ cannot pair by code. Update CrowdCode™ on it, or scan its code instead.", false);
            }
            throw new Failed(error.isEmpty() ? "The computer answered " + status + "." : error, false);
        } catch (javax.net.ssl.SSLException e) {
            throw new Failed("The computer's certificate is not the one it announced. Pairing stopped.", false);
        } catch (IOException e) {
            throw new Failed("The computer cannot be reached. Is this phone on the same Wi-Fi?", false);
        } catch (Failed e) {
            throw e;
        } catch (Exception e) {
            throw new Failed("Pairing failed: " + e.getMessage(), false);
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private static String read(InputStream in) throws IOException {
        try (InputStream s = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = s.read(buf)) > 0 && out.size() < (1 << 16)) {
                out.write(buf, 0, n);
            }
            return out.toString("UTF-8");
        }
    }
}
