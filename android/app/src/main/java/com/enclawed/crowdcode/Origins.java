package com.enclawed.crowdcode;

import java.net.URI;
import java.util.Locale;

/** Origins (scheme, host, port) of https addresses. Plain Java so it is unit-tested. */
public final class Origins {
    private Origins() {}

    /**
     * The origin of an https address, as "https://host:port" (port always written; IPv6 in
     * brackets), or null when it is not an https address with a host.
     */
    public static String of(String url) {
        if (url == null) {
            return null;
        }
        try {
            URI u = new URI(url);
            if (u.getScheme() == null || !"https".equals(u.getScheme().toLowerCase(Locale.ROOT))) {
                return null;
            }
            String host = u.getHost();
            if (host == null || host.isEmpty()) {
                return null;
            }
            host = host.toLowerCase(Locale.ROOT);
            if (host.contains(":") && !host.startsWith("[")) {
                host = "[" + host + "]";
            }
            int port = u.getPort() == -1 ? 443 : u.getPort();
            return "https://" + host + ":" + port;
        } catch (Exception e) {
            return null;
        }
    }

    /** Both addresses are https and share scheme, host and port. */
    public static boolean same(String a, String b) {
        String x = of(a);
        return x != null && x.equals(of(b));
    }
}
