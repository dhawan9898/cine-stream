---
name: android-build
description: Build a debug APK of CineStream or AniStream, run the native unit tests, or inspect an APK in a cloud session, where no Android SDK is installed.
---

# Android build in a cloud session

CI builds every pull request, so do this only when you change native code, Gradle, Capacitor or `patch-android.mjs`, or need an APK to inspect. It takes about 10 seconds to set up and 1 to 2 minutes to build. Nothing here signs or publishes.

## 1. SDK (once per session)

```bash
export ANDROID_HOME=$HOME/android-sdk
if [ ! -x $ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager ]; then
  mkdir -p $ANDROID_HOME/cmdline-tools /tmp/clt
  V=$(curl -fsS https://dl.google.com/android/repository/repository2-3.xml | grep -o 'commandlinetools-linux-[0-9]*' | sort -t- -k3 -n | tail -1)
  curl -fsS -o /tmp/clt/t.zip https://dl.google.com/android/repository/${V}_latest.zip
  (cd /tmp/clt && unzip -q -o t.zip && mv cmdline-tools $ANDROID_HOME/cmdline-tools/latest)
fi
SM=$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager
yes | $SM --licenses >/dev/null 2>&1 || true
$SM "platform-tools" "platforms;android-36" "platforms;android-37.0" >/dev/null 2>&1   # AniStream: 36, CineStream: 37
ls $ANDROID_HOME/platforms
```

## 2. Maven mirror (once per session)

Maven Central often answers 429 to cloud machines. Google's official mirror does not:

```bash
mkdir -p ~/.gradle/init.d && cat > ~/.gradle/init.d/central-mirror.gradle <<'EOF'
def mirror = { repos ->
  repos.withType(MavenArtifactRepository).configureEach { r ->
    if (r.url.host in ['repo.maven.apache.org', 'repo1.maven.org']) r.url = uri('https://maven-central.storage-download.googleapis.com/maven2/')
  }
}
settingsEvaluated { s -> mirror(s.pluginManagement.repositories); mirror(s.dependencyResolutionManagement.repositories) }
allprojects { mirror(buildscript.repositories); mirror(repositories) }
EOF
```

## 3. Build

AniStream (`android/` is committed; `cap sync` must leave `git status` clean):

```bash
npm ci && npm run build && npx cap sync android
(cd android && ./gradlew assembleDebug -q > /tmp/gradle.log 2>&1; tail -5 /tmp/gradle.log)
```

CineStream (`android/` is generated and ignored by git; Capacitor 9 needs Node 24):

```bash
npm i --prefix /tmp/node24 node@24 --silent --no-audit --no-fund
export PATH=/tmp/node24/node_modules/.bin:$PATH
npm ci && VITE_TMDB_API_KEY=x npm run build
rm -rf android && npx cap add android && npx cap sync android
node scripts/patch-android.mjs --version 0.0.1 --version-code 1
(cd android && ./gradlew assembleDebug -q > /tmp/gradle.log 2>&1; tail -5 /tmp/gradle.log)
```

The APK is `android/app/build/outputs/apk/debug/app-debug.apk`. Native tests (CineStream): `./gradlew testReleaseUnitTest`.

## 4. Inspect

```bash
BT=$(ls -d $ANDROID_HOME/build-tools/* | tail -1)
$BT/aapt2 dump badging app.apk | grep -E 'package|Sdk|permission|debuggable'
$BT/apksigner verify --print-certs -v app.apk
```

Read logs with `tail` or `grep`; never print a whole Gradle log.
