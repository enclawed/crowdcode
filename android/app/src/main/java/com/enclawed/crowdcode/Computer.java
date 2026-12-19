package com.enclawed.crowdcode;

/** A paired computer: its name, base address, certificate fingerprint and sign-in token. */
public final class Computer {
    public final String name;
    public final String url;
    public final String fingerprint;
    public final String token;

    public Computer(String name, String url, String fingerprint, String token) {
        this.name = name;
        this.url = url;
        this.fingerprint = fingerprint;
        this.token = token;
    }

    /** The address shown under the name: host[:port]. */
    public String shownAddress() {
        return url.startsWith("https://") ? url.substring("https://".length()) : url;
    }
}
