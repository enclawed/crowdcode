package com.enclawed.crowdcode;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import org.junit.Test;

public class PairingLinkTest {
    static final String FP = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    private static void rejects(String link) {
        try {
            PairingLink.parse(link);
            fail("accepted: " + link);
        } catch (PairingLink.Invalid expected) {
            // refused, as it should be
        }
    }

    @Test
    public void parsesAGoodLink() throws Exception {
        PairingLink p = PairingLink.parse("crowdcode://pair?u=https%3A%2F%2F192.168.1.20%3A7443&t=abc_DEF-123&fp=" + FP + "&n=Alfredo%27s%20laptop");
        assertEquals("https://192.168.1.20:7443", p.url);
        assertEquals("abc_DEF-123", p.token);
        assertEquals(FP, p.fingerprint);
        assertEquals("Alfredo's laptop", p.name);
    }

    @Test
    public void roundTripsThroughBuild() throws Exception {
        PairingLink p = PairingLink.parse(PairingLink.build("https://10.0.0.5:7443/", "tok", FP, "Desk & co"));
        assertEquals("https://10.0.0.5:7443", p.url);
        assertEquals("Desk & co", p.name);
    }

    @Test
    public void nameDefaultsToTheHost() throws Exception {
        PairingLink p = PairingLink.parse("crowdcode://pair?u=https%3A%2F%2F10.0.0.5%3A7443&t=x&fp=" + FP);
        assertEquals("10.0.0.5", p.name);
    }

    @Test
    public void normalizesIpv6AndDefaultPort() throws Exception {
        assertEquals("https://[fe80::1]:7443", PairingLink.normalizeBase("https://[fe80::1]:7443"));
        assertEquals("https://host.local", PairingLink.normalizeBase("https://Host.local:443/"));
    }

    @Test
    public void rejectsNonHttps() {
        rejects("crowdcode://pair?u=http%3A%2F%2F192.168.1.20%3A7443&t=x&fp=" + FP);
        rejects("crowdcode://pair?u=ftp%3A%2F%2F192.168.1.20&t=x&fp=" + FP);
        rejects("crowdcode://pair?u=192.168.1.20%3A7443&t=x&fp=" + FP);
    }

    @Test
    public void rejectsAddressesWithMore() {
        rejects("crowdcode://pair?u=https%3A%2F%2F192.168.1.20%3A7443%2Fpath&t=x&fp=" + FP);
        rejects("crowdcode://pair?u=https%3A%2F%2Fuser%40192.168.1.20&t=x&fp=" + FP);
        rejects("crowdcode://pair?u=https%3A%2F%2F192.168.1.20%3Fq%3D1&t=x&fp=" + FP);
        rejects("crowdcode://pair?t=x&fp=" + FP);
    }

    @Test
    public void rejectsBadFingerprints() {
        rejects("crowdcode://pair?u=https%3A%2F%2F1.2.3.4&t=x&fp=" + FP.substring(1));
        rejects("crowdcode://pair?u=https%3A%2F%2F1.2.3.4&t=x&fp=" + FP + "0");
        rejects("crowdcode://pair?u=https%3A%2F%2F1.2.3.4&t=x&fp=" + FP.toUpperCase());
        rejects("crowdcode://pair?u=https%3A%2F%2F1.2.3.4&t=x&fp=" + FP.replace('a', 'g'));
        rejects("crowdcode://pair?u=https%3A%2F%2F1.2.3.4&t=x");
    }

    @Test
    public void rejectsMissingOrBadToken() {
        rejects("crowdcode://pair?u=https%3A%2F%2F1.2.3.4&fp=" + FP);
        rejects("crowdcode://pair?u=https%3A%2F%2F1.2.3.4&t=&fp=" + FP);
        rejects("crowdcode://pair?u=https%3A%2F%2F1.2.3.4&t=a%2Fb&fp=" + FP);
    }

    @Test
    public void rejectsOtherLinks() {
        rejects(null);
        rejects("https://192.168.1.20:7443/?t=x");
        rejects("crowdcode://other?u=https%3A%2F%2F1.2.3.4&t=x&fp=" + FP);
    }
}
