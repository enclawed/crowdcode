# CrowdCode™ for Android

The Android app is a client of a computer running CrowdCode™ with phone access on
(`ccode web --lan`). It finds or pairs with that computer and shows its CrowdCode™
session in a WebView. It never runs CrowdCode™ itself.

- Package `com.enclawed.crowdcode`, Android 8.0 (API 26) and later, targets API 35.
- Java, no AndroidX. One library: ZXing Android Embedded (Apache-2.0) for the QR scanner.
  No analytics, no Firebase, no Play Services; WebView Safe Browsing and metrics are off.
- No cleartext traffic. Every connection to a computer is pinned to the SHA-256 of the
  certificate it was paired with (the certificate is self-signed and named after an IP).

## Pairing

- **Scan the code** on the computer's screen, or open it with the phone's camera app: the
  QR code holds `crowdcode://pair?u=<https base URL>&t=<token>&fp=<cert SHA-256>&n=<name>`.
- **Type the link**: paste the same `crowdcode://pair?…` link.
- **Find computers on this network**: DNS-SD `_crowdcode._tcp` (TXT `v`, `n`, `fp`, `p`).
  Tapping one asks the computer to pair (`POST /api/pair/request`); type the 6-digit code it
  shows and check that it shows the same `XXXX-XXXX` (computed by the app from the
  fingerprint), then `POST /api/pair/confirm` returns the sign-in token.

Long-press a computer on the home screen to forget it. The saved tokens stay in the app's
private storage and are excluded from backups.

## Build

```sh
scripts/build-android.sh           # in Docker (builds the image the first time)
scripts/build-android.sh --local   # with this machine's JAVA_HOME (JDK 17) and ANDROID_HOME
```

The Docker build uses `android/docker/Dockerfile` (Temurin JDK 17, Android command-line
tools checked by SHA-256, platform android-35, build-tools 35.0.0; building it accepts
Google's Android SDK license). Gradle is the pinned wrapper (8.9, distribution checked by
SHA-256) with Android Gradle Plugin 8.7.3; its cache is the docker volume
`crowdcode-android-gradle`. Docker must be usable by your user (member of the `docker`
group).

The build runs the unit tests (pairing links, check strings, fingerprints, origins), builds
the signed release APK and checks it (`apksigner verify`, `aapt2 dump`, `zipalign -c`), then
writes:

- `dist/android/CrowdCode-<version>.apk` and `CrowdCode-<version>.apk.sha256`
  (version from the repository's `package.json`; versionCode = major·10000 + minor·100 + patch)
- a copy in the Windows user's Downloads folder when run in WSL (or in `$CC_APK_COPY_TO`).

## The release key

The APK is signed with `~/.config/crowdcode-release/android-release.jks` (alias `crowdcode`,
RSA 4096, valid 30 years). Its password is in `~/.config/crowdcode-release/android-release.pass`.
The build script makes both the first time if they are missing. They are never in the
repository and are mounted read-only into the build container.

**Back up both files somewhere safe.** Android installs an update only when it is signed with
the same key: without this key, a new version cannot install over the app, and every phone
would have to uninstall it (losing its pairings) first.

## Install

1. Copy `CrowdCode-<version>.apk` to the phone (or download it there).
2. Open it; Android asks to allow installing apps from that source (the Files app or the
   browser) the first time.
3. Check the file first if you like: its SHA-256 is in `CrowdCode-<version>.apk.sha256`.

Or with a USB cable and developer options on: `adb install -r dist/android/CrowdCode-<version>.apk`.

On the computer, run CrowdCode™ with phone access on. A computer running CrowdCode™ in WSL
needs `networkingMode=mirrored` in `.wslconfig` so phones on the Wi-Fi can reach it.
