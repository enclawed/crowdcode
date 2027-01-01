package com.enclawed.crowdcode;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;

/**
 * Finds CrowdCode computers on this network: DNS-SD service type _crowdcode._tcp, with TXT
 * records v (version), n (name), fp (certificate SHA-256) and p (HTTPS port). Holds a Wi-Fi
 * multicast lock while it looks. Listener calls arrive on the main thread.
 */
public final class Discovery {
    public static final String SERVICE_TYPE = "_crowdcode._tcp";

    /** A computer announcing itself. */
    public static final class Found {
        public final String serviceName;
        public final String name;
        public final String url;
        public final String fingerprint;
        public final String version;

        Found(String serviceName, String name, String url, String fingerprint, String version) {
            this.serviceName = serviceName;
            this.name = name;
            this.url = url;
            this.fingerprint = fingerprint;
            this.version = version;
        }
    }

    public interface Listener {
        void onFound(Found found);

        void onLost(String serviceName);

        void onStatus(String message);
    }

    private final NsdManager nsd;
    private final WifiManager.MulticastLock lock;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Listener listener;
    private final ArrayDeque<NsdServiceInfo> toResolve = new ArrayDeque<>();
    private NsdManager.DiscoveryListener discovery;
    private boolean resolving;

    public Discovery(Context context, Listener listener) {
        Context app = context.getApplicationContext();
        nsd = (NsdManager) app.getSystemService(Context.NSD_SERVICE);
        WifiManager wifi = (WifiManager) app.getSystemService(Context.WIFI_SERVICE);
        lock = wifi == null ? null : wifi.createMulticastLock("crowdcode-discovery");
        if (lock != null) {
            lock.setReferenceCounted(false);
        }
        this.listener = listener;
    }

    public boolean running() {
        return discovery != null;
    }

    public void start() {
        if (discovery != null || nsd == null) {
            return;
        }
        if (lock != null) {
            lock.acquire();
        }
        discovery = new NsdManager.DiscoveryListener() {
            @Override
            public void onStartDiscoveryFailed(String serviceType, int errorCode) {
                main.post(() -> {
                    listener.onStatus("Looking for computers failed (" + errorCode + "). Is Wi-Fi on?");
                    discovery = null;
                    releaseLock();
                });
            }

            @Override
            public void onStopDiscoveryFailed(String serviceType, int errorCode) {}

            @Override
            public void onDiscoveryStarted(String serviceType) {
                main.post(() -> listener.onStatus("Looking for computers on this network…"));
            }

            @Override
            public void onDiscoveryStopped(String serviceType) {}

            @Override
            public void onServiceFound(NsdServiceInfo info) {
                main.post(() -> {
                    toResolve.add(info);
                    resolveNext();
                });
            }

            @Override
            public void onServiceLost(NsdServiceInfo info) {
                main.post(() -> listener.onLost(info.getServiceName()));
            }
        };
        try {
            nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discovery);
        } catch (RuntimeException e) {
            discovery = null;
            releaseLock();
            listener.onStatus("Looking for computers failed: " + e.getMessage());
        }
    }

    public void stop() {
        if (discovery != null) {
            try {
                nsd.stopServiceDiscovery(discovery);
            } catch (RuntimeException e) {
                // already stopped
            }
            discovery = null;
        }
        toResolve.clear();
        releaseLock();
    }

    private void releaseLock() {
        if (lock != null && lock.isHeld()) {
            lock.release();
        }
    }

    // One resolution at a time: older NsdManager refuses a second while one is running.
    @SuppressWarnings("deprecation")
    private void resolveNext() {
        if (resolving || discovery == null || toResolve.isEmpty()) {
            return;
        }
        resolving = true;
        NsdServiceInfo next = toResolve.poll();
        try {
            nsd.resolveService(next, new NsdManager.ResolveListener() {
                @Override
                public void onResolveFailed(NsdServiceInfo info, int errorCode) {
                    main.post(() -> {
                        resolving = false;
                        resolveNext();
                    });
                }

                @Override
                public void onServiceResolved(NsdServiceInfo info) {
                    main.post(() -> {
                        resolving = false;
                        Found f = toFound(info);
                        if (f != null && discovery != null) {
                            listener.onFound(f);
                        }
                        resolveNext();
                    });
                }
            });
        } catch (RuntimeException e) {
            resolving = false;
        }
    }

    @SuppressWarnings("deprecation")
    private static Found toFound(NsdServiceInfo info) {
        Map<String, byte[]> attrs = info.getAttributes();
        String fp = text(attrs, "fp");
        if (fp == null || !Pins.isFingerprint(fp.toLowerCase(java.util.Locale.ROOT))) {
            return null; // without a fingerprint there is nothing to trust
        }
        fp = fp.toLowerCase(java.util.Locale.ROOT);
        List<InetAddress> addrs = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= 34) {
            addrs.addAll(info.getHostAddresses());
        } else if (info.getHost() != null) {
            addrs.add(info.getHost());
        }
        // An IPv4 address first: the computer's certificate names it most likely.
        Collections.sort(addrs, (a, b) -> Boolean.compare(!(a instanceof Inet4Address), !(b instanceof Inet4Address)));
        if (addrs.isEmpty()) {
            return null;
        }
        InetAddress a = addrs.get(0);
        String host = a.getHostAddress();
        if (a instanceof Inet6Address) {
            int pct = host.indexOf('%');
            if (pct >= 0) {
                host = host.substring(0, pct);
            }
            host = "[" + host + "]";
        }
        int port = info.getPort();
        String p = text(attrs, "p");
        if (port <= 0 && p != null) {
            try {
                port = Integer.parseInt(p.trim());
            } catch (NumberFormatException e) {
                return null;
            }
        }
        if (port <= 0 || port > 65535) {
            return null;
        }
        String name = text(attrs, "n");
        if (name == null || name.trim().isEmpty()) {
            name = info.getServiceName();
        }
        String url = "https://" + host + (port == 443 ? "" : ":" + port);
        return new Found(info.getServiceName(), name.trim(), url, fp, text(attrs, "v"));
    }

    private static String text(Map<String, byte[]> attrs, String key) {
        if (attrs == null) {
            return null;
        }
        byte[] v = attrs.get(key);
        return v == null ? null : new String(v, StandardCharsets.UTF_8);
    }
}
