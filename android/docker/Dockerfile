# Build environment for the CrowdCode™ Android app: JDK 17 and the Android SDK
# (command-line tools, platform android-35, build-tools 35.0.0). Gradle itself comes
# from the project's pinned Gradle wrapper; its cache lives in a named volume.
FROM eclipse-temurin:17-jdk

ARG CMDLINE_TOOLS=commandlinetools-linux-11076708_latest.zip
ARG CMDLINE_TOOLS_SHA256=2d2d50857e4eb553af5a6dc3ad507a17adf43d115264b1afc116f95c92e5e258

ENV ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    GRADLE_USER_HOME=/gradle \
    HOME=/tmp

RUN apt-get update \
 && apt-get install -y --no-install-recommends unzip curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN curl -fsSLo /tmp/clt.zip "https://dl.google.com/android/repository/${CMDLINE_TOOLS}" \
 && echo "${CMDLINE_TOOLS_SHA256}  /tmp/clt.zip" | sha256sum -c - \
 && mkdir -p "${ANDROID_HOME}/cmdline-tools" \
 && unzip -q /tmp/clt.zip -d "${ANDROID_HOME}/cmdline-tools" \
 && mv "${ANDROID_HOME}/cmdline-tools/cmdline-tools" "${ANDROID_HOME}/cmdline-tools/latest" \
 && rm /tmp/clt.zip

ENV PATH="${ANDROID_HOME}/cmdline-tools/latest/bin:${ANDROID_HOME}/build-tools/35.0.0:${PATH}"

# Accepting Google's Android SDK license (approved by the project owner).
RUN yes | sdkmanager --licenses > /dev/null \
 && sdkmanager --install "platforms;android-35" "build-tools;35.0.0" > /dev/null \
 && chmod -R a+rX "${ANDROID_HOME}"

# The Gradle cache volume starts as this directory: writable by the host user the build runs as.
RUN mkdir -p /gradle && chmod 1777 /gradle
VOLUME /gradle

WORKDIR /work/android
