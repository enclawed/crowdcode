package com.enclawed.crowdcode;

import java.security.SecureRandom;
import java.security.cert.CertificateEncodingException;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * TLS for one connection to one computer: the only certificate trusted is the one whose
 * SHA-256 (DER) is the pinned fingerprint. The computer's certificate is self-signed and
 * named after an IP address, so this pin replaces both the chain and the name check, for
 * this connection only. Nothing global changes.
 */
public final class PinnedTls {
    private PinnedTls() {}

    public static void apply(HttpsURLConnection conn, String fingerprint) throws Exception {
        if (!Pins.isFingerprint(fingerprint)) {
            throw new CertificateException("no valid fingerprint to pin");
        }
        X509TrustManager tm = new X509TrustManager() {
            @Override
            public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                throw new CertificateException("client certificates are not used");
            }

            @Override
            public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                if (chain == null || chain.length == 0 || !Pins.matches(chain[0].getEncoded(), fingerprint)) {
                    throw new CertificateException("the computer's certificate is not the paired one");
                }
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return new X509Certificate[0];
            }
        };
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, new TrustManager[] {tm}, new SecureRandom());
        conn.setSSLSocketFactory(ctx.getSocketFactory());
        HostnameVerifier pinned = (host, session) -> {
            try {
                java.security.cert.Certificate[] peer = session.getPeerCertificates();
                return peer.length > 0 && Pins.matches(peer[0].getEncoded(), fingerprint);
            } catch (SSLPeerUnverifiedException | CertificateEncodingException e) {
                return false;
            }
        };
        conn.setHostnameVerifier(pinned);
    }
}
