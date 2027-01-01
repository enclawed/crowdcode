package com.enclawed.crowdcode;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import org.junit.Test;

public class PinsTest {
    // SHA-256("abc")
    static final String ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    @Test
    public void hashesDer() {
        assertEquals(ABC, Pins.sha256Hex("abc".getBytes(StandardCharsets.US_ASCII)));
    }

    @Test
    public void checkStringIsFirstEightHexUppercase() {
        assertEquals("BA78-16BF", Pins.checkString(ABC));
        assertEquals("0123-4567", Pins.checkString(PairingLinkTest.FP));
    }

    @Test(expected = IllegalArgumentException.class)
    public void checkStringRefusesBadFingerprint() {
        Pins.checkString("ba7816bf");
    }

    @Test
    public void comparesChecks() {
        assertTrue(Pins.sameCheck("BA78-16BF", "ba78-16bf "));
        assertFalse(Pins.sameCheck("BA78-16BF", "BA78-16BE"));
        assertFalse(Pins.sameCheck("BA78-16BF", null));
    }

    @Test
    public void matchesOnlyTheSameCertificate() {
        byte[] der = "abc".getBytes(StandardCharsets.US_ASCII);
        assertTrue(Pins.matches(der, ABC));
        assertFalse(Pins.matches("abd".getBytes(StandardCharsets.US_ASCII), ABC));
        assertFalse(Pins.matches(der, ABC.toUpperCase()));
        assertFalse(Pins.matches(der, ABC.substring(2)));
        assertFalse(Pins.matches(null, ABC));
        assertFalse(Pins.matches(der, null));
    }

    @Test
    public void comparesFingerprints() {
        assertTrue(Pins.sameFingerprint(ABC, ABC));
        assertFalse(Pins.sameFingerprint(ABC, PairingLinkTest.FP));
        assertFalse(Pins.sameFingerprint(ABC, ""));
        assertFalse(Pins.sameFingerprint(null, null));
    }

    @Test
    public void comparesOrigins() {
        assertTrue(Origins.same("https://192.168.1.20:7443/", "https://192.168.1.20:7443/api/state"));
        assertTrue(Origins.same("https://host", "https://HOST:443/x"));
        assertFalse(Origins.same("https://192.168.1.20:7443", "https://192.168.1.20:7444"));
        assertFalse(Origins.same("https://192.168.1.20:7443", "http://192.168.1.20:7443"));
        assertFalse(Origins.same("https://192.168.1.20:7443", "https://192.168.1.21:7443"));
        assertFalse(Origins.same("http://a", "http://a"));
        assertFalse(Origins.same(null, "https://a"));
    }
}
