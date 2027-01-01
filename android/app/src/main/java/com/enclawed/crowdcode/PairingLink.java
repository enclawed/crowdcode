package com.enclawed.crowdcode;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * A pairing link, the content of the QR code a CrowdCode computer shows:
 * crowdcode://pair?u=&lt;https base URL&gt;&amp;t=&lt;token&gt;&amp;fp=&lt;sha-256 hex&gt;&amp;n=&lt;name&gt;
 */
public final class PairingLink {
    private static final Pattern TOKEN = Pattern.compile("[A-Za-z0-9_-]+={0,2}");

    /** The computer's base address, normalized: https://host[:port], no trailing slash. */
    public final String url;
    public final String token;
    public final String fingerprint;
    public final String name;

    private PairingLink(String url, String token, String fingerprint, String name) {
        this.url = url;
        this.token = token;
        this.fingerprint = fingerprint;
        this.name = name;
    }

    /** Thrown with a sentence the person can read. */
    public static final class Invalid extends Exception {
        public Invalid(String message) {
            super(message);
        }
    }

    public static PairingLink parse(String link) throws Invalid {
        if (link == null) {
            throw new Invalid("No link.");
        }
        link = link.trim();
        String prefix = "crowdcode://pair?";
        if (!link.regionMatches(true, 0, prefix, 0, prefix.length())) {
            throw new Invalid("This is not a CrowdCode™ pairing link.");
        }
        String query = link.substring(prefix.length());
        int hash = query.indexOf('#');
        if (hash >= 0) {
            query = query.substring(0, hash);
        }
        Map<String, String> q = new HashMap<>();
        for (String part : query.split("&")) {
            if (part.isEmpty()) {
                continue;
            }
            int eq = part.indexOf('=');
            String k = eq < 0 ? part : part.substring(0, eq);
            String v = eq < 0 ? "" : part.substring(eq + 1);
            try {
                q.put(URLDecoder.decode(k, "UTF-8"), URLDecoder.decode(v, "UTF-8"));
            } catch (Exception e) {
                throw new Invalid("The link is damaged.");
            }
        }
        String url = normalizeBase(q.get("u"));
        String t = q.get("t");
        if (t == null || t.isEmpty()) {
            throw new Invalid("The link has no sign-in token.");
        }
        if (!TOKEN.matcher(t).matches()) {
            throw new Invalid("The link's sign-in token is damaged.");
        }
        String fp = q.get("fp");
        if (fp == null || !Pins.isFingerprint(fp)) {
            throw new Invalid("The link's certificate fingerprint is damaged.");
        }
        String n = q.get("n");
        if (n == null || n.trim().isEmpty()) {
            n = hostOf(url);
        }
        n = n.trim();
        if (n.length() > 80) {
            n = n.substring(0, 80);
        }
        return new PairingLink(url, t, fp, n);
    }

    /**
     * An https base address ("https://192.168.1.20:7443", optionally with a trailing "/"),
     * as https://host[:port]. Anything else (http, a path, a query, user info) is refused.
     */
    public static String normalizeBase(String u) throws Invalid {
        if (u == null || u.isEmpty()) {
            throw new Invalid("The link has no computer address.");
        }
        URI uri;
        try {
            uri = new URI(u.trim());
        } catch (Exception e) {
            throw new Invalid("The link's computer address is damaged.");
        }
        if (uri.getScheme() == null || !"https".equals(uri.getScheme().toLowerCase(Locale.ROOT))) {
            throw new Invalid("The computer's address must start with https://.");
        }
        String host = uri.getHost();
        if (host == null || host.isEmpty() || uri.getRawUserInfo() != null) {
            throw new Invalid("The link's computer address is damaged.");
        }
        String path = uri.getRawPath();
        if ((path != null && !path.isEmpty() && !path.equals("/")) || uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new Invalid("The link's computer address is damaged.");
        }
        host = host.toLowerCase(Locale.ROOT);
        if (host.contains(":") && !host.startsWith("[")) {
            host = "[" + host + "]";
        }
        int port = uri.getPort();
        if (port == 0 || port > 65535) {
            throw new Invalid("The link's computer address is damaged.");
        }
        return "https://" + host + (port == -1 || port == 443 ? "" : ":" + port);
    }

    static String hostOf(String base) {
        try {
            return new URI(base).getHost();
        } catch (Exception e) {
            return base;
        }
    }

    /** Builds a pairing link (used by the tests, and handy to share). */
    public static String build(String url, String token, String fp, String name) {
        return "crowdcode://pair?u=" + enc(url) + "&t=" + enc(token) + "&fp=" + enc(fp) + "&n=" + enc(name);
    }

    private static String enc(String s) {
        try {
            return java.net.URLEncoder.encode(s, StandardCharsets.UTF_8.name()).replace("+", "%20");
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
