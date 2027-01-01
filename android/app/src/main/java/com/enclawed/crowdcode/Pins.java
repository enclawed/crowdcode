package com.enclawed.crowdcode;

import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.regex.Pattern;

/** Certificate fingerprints: SHA-256 of the DER certificate, 64 lowercase hex characters. */
public final class Pins {
    private static final Pattern FP = Pattern.compile("[0-9a-f]{64}");

    private Pins() {}

    /** True when s is a fingerprint in the exact form CrowdCode uses (64 lowercase hex). */
    public static boolean isFingerprint(String s) {
        return s != null && FP.matcher(s).matches();
    }

    /** SHA-256 of der, as 64 lowercase hex characters. */
    public static String sha256Hex(byte[] der) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(der);
            StringBuilder sb = new StringBuilder(64);
            for (byte b : d) {
                sb.append(Character.forDigit((b >> 4) & 0xf, 16)).append(Character.forDigit(b & 0xf, 16));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    /**
     * Does the certificate (DER) have the pinned fingerprint? A malformed pin or a missing
     * certificate never matches. Compared in constant time.
     */
    public static boolean matches(byte[] der, String pinnedFp) {
        if (der == null || !isFingerprint(pinnedFp)) {
            return false;
        }
        return sameFingerprint(sha256Hex(der), pinnedFp);
    }

    /** Two fingerprints are the same (both must be well formed). Constant time. */
    public static boolean sameFingerprint(String a, String b) {
        if (!isFingerprint(a) || !isFingerprint(b)) {
            return false;
        }
        return MessageDigest.isEqual(a.getBytes(java.nio.charset.StandardCharsets.US_ASCII),
                b.getBytes(java.nio.charset.StandardCharsets.US_ASCII));
    }

    /**
     * The check both screens show while pairing: the fingerprint's first 8 hex characters,
     * uppercase, as XXXX-XXXX.
     */
    public static String checkString(String fp) {
        if (!isFingerprint(fp)) {
            throw new IllegalArgumentException("not a fingerprint");
        }
        String s = fp.substring(0, 8).toUpperCase(Locale.ROOT);
        return s.substring(0, 4) + "-" + s.substring(4);
    }

    /** The check the computer sent equals ours (spaces and case aside). */
    public static boolean sameCheck(String ours, String theirs) {
        if (ours == null || theirs == null) {
            return false;
        }
        return ours.trim().equalsIgnoreCase(theirs.trim());
    }
}
