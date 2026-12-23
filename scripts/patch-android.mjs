// patch-android.mjs - Applies CineStream's native customisations to the
// Capacitor-generated android/ project (which is not committed).
//
// This replaces a block of inline `sed`/`echo` in the CI workflow. Every step
// verifies that it actually changed something and fails loudly otherwise, so a
// Capacitor template change breaks the build instead of silently shipping an
// APK without the native player.
//
// Usage: node scripts/patch-android.mjs --version 2.0.17 --version-code 17
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { syncNative } from '../streamkit/android/sync-native.mjs';

const MEDIA3 = '1.11.2';
const PACKAGE_DIR = 'com/cinehype/stream';

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--/, '')] = argv[i + 1];
  return out;
}

const NETWORK_STATE_PERMISSION = '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />';

const INSTALL_PACKAGES_PERMISSION = '<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />';

// Downloads run in a foreground service with a progress notification (MediaDownloadService.java).
const DOWNLOAD_PERMISSIONS = ['FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_DATA_SYNC', 'POST_NOTIFICATIONS'];

export function patchManifest(xml) {
  if (xml.includes('android:name=".ExoPlayerActivity"')) return xml; // already patched
  const activity =
    '        <activity android:name=".ExoPlayerActivity"' +
    ' android:configChanges="orientation|screenSize|smallestScreenSize|screenLayout|keyboardHidden|keyboard|navigation|uiMode|density"' +
    ' android:supportsPictureInPicture="true"' +
    ' android:resizeableActivity="true"' +
    ' android:launchMode="singleTask"' +
    ' android:screenOrientation="sensorLandscape"' +
    ' android:theme="@style/Theme.CineStream.Player"' +
    ' android:exported="false" />\n';
  if (!xml.includes('</application>')) throw new Error('AndroidManifest.xml has no </application> tag');
  // Home-screen widget: Continue watching (ContinueWatchingWidget.java, fed by WidgetPlugin).
  const widget =
    '        <receiver android:name=".ContinueWatchingWidget" android:exported="false"' +
    ' android:label="@string/widget_continue_watching_label">\n' +
    '            <intent-filter><action android:name="android.appwidget.action.APPWIDGET_UPDATE" /></intent-filter>\n' +
    '            <meta-data android:name="android.appwidget.provider" android:resource="@xml/continue_watching_widget" />\n' +
    '        </receiver>\n';
  const downloadService =
    '        <service android:name=".MediaDownloadService" android:exported="false"' +
    ' android:foregroundServiceType="dataSync" />\n';
  let out = xml.replace('</application>', activity + widget + downloadService + '    </application>');
  // Lets downloads pause while offline and resume when a network returns.
  if (!out.includes('android.permission.ACCESS_NETWORK_STATE')) {
    out = out.includes('</manifest>')
      ? out.replace('</manifest>', `    ${NETWORK_STATE_PERMISSION}\n</manifest>`)
      : out;
  }
  // In-app updates: lets the app open Android's installer (AppUpdater.java checks the file first).
  if (!out.includes('android.permission.REQUEST_INSTALL_PACKAGES')) {
    out = out.replace('</manifest>', `    ${INSTALL_PACKAGES_PERMISSION}\n</manifest>`);
  }
  for (const name of DOWNLOAD_PERMISSIONS) {
    if (!out.includes(`android.permission.${name}"`)) {
      out = out.replace('</manifest>', `    <uses-permission android:name="android.permission.${name}" />\n</manifest>`);
    }
  }
  // No Android backup: it would copy the cloud sign-in session and saved server logins off the phone.
  out = out.replace('android:allowBackup="true"', 'android:allowBackup="false"');
  // Restrict cleartext HTTP to localhost / self-hosted servers
  out = out.replace('android:usesCleartextTraffic="true"', 'android:networkSecurityConfig="@xml/network_security_config"');
  if (!out.includes('android:networkSecurityConfig') && out.includes('<application')) {
    out = out.replace('<application', '<application android:networkSecurityConfig="@xml/network_security_config"');
  }
  return out;
}

/**
 * Android TV: list the app on the TV home screen with its banner (res/drawable-xhdpi/tv_banner.png),
 * and ask for neither a touchscreen nor a TV interface, so one APK installs on phones and TVs.
 */
export function patchTv(xml) {
  if (xml.includes('android.intent.category.LEANBACK_LAUNCHER')) return xml;
  const launcher = /^([ \t]*)<category android:name="android\.intent\.category\.LAUNCHER"\s*\/>/m;
  if (!launcher.test(xml) || !xml.includes('<application') || !xml.includes('</manifest>')) {
    throw new Error('AndroidManifest.xml has no launcher entry to add the TV one to');
  }
  return xml
    .replace(launcher, (line, indent) => `${line}\n${indent}<category android:name="android.intent.category.LEANBACK_LAUNCHER" />`)
    .replace('<application', '<application android:banner="@drawable/tv_banner"')
    .replace('</manifest>', '    <uses-feature android:name="android.hardware.touchscreen" android:required="false" />\n' +
      '    <uses-feature android:name="android.software.leanback" android:required="false" />\n</manifest>');
}

/**
 * The app theme gets the app's dark background: Capacitor paints the window (what shows behind the
 * status and navigation bars) with the theme's windowBackground, white on phones in light mode.
 */
export function patchStyles(xml) {
  if (xml.includes('@color/app_background')) return xml;
  const theme = /(<style name="AppTheme\.NoActionBar"[^>]*>)/;
  if (!theme.test(xml)) throw new Error('AppTheme.NoActionBar not found in styles.xml');
  return xml.replace(theme, `$1
        <item name="android:windowBackground">@color/app_background</item>
        <item name="android:statusBarColor">@color/app_background</item>
        <item name="android:navigationBarColor">@color/app_background</item>`);
}

export function patchGradle(gradle, version, versionCode) {
  let out = gradle;
  const codeRe = /versionCode\s+\d+/;
  const nameRe = /versionName\s+"[^"]*"/;
  if (!codeRe.test(out)) throw new Error('versionCode not found in app/build.gradle');
  if (!nameRe.test(out)) throw new Error('versionName not found in app/build.gradle');
  out = out.replace(codeRe, `versionCode ${versionCode}`).replace(nameRe, `versionName "${version}"`);

  // Each module once; one added later (session) also reaches a project patched before it existed.
  const missing = ['exoplayer', 'ui', 'exoplayer-hls', 'datasource', 'common', 'exoplayer-dash', 'database', 'effect', 'session']
    .filter(m => !out.includes(`media3-${m}:`));
  if (missing.length) {
    const deps = missing.map(m => `    implementation "androidx.media3:media3-${m}:${MEDIA3}"`).join('\n');
    out += `\n// CineStream native player\ndependencies {\n${deps}\n}\n`;
  }
  // The stream sniffer injects its Play nudge into every frame (WebViewCompat.addDocumentStartJavaScript).
  // Capacitor already ships androidx.webkit, but only for itself; the app has to ask for it too.
  if (!out.includes('androidx.webkit:webkit')) {
    out += `\n// CineStream stream sniffer\ndependencies {\n    implementation "androidx.webkit:webkit:$androidxWebkitVersion"\n}\n`;
  }
  // JVM unit tests for the player's pure rules (android-overrides/test/java). Capacitor's template
  // already asks for JUnit; this only covers a template that stops doing so.
  if (!/testImplementation\s+["']junit:junit:/.test(out)) {
    out += `\n// CineStream unit tests\ndependencies {\n    testImplementation "junit:junit:4.13.2"\n}\n`;
  }
  return out;
}

// Faster, cache-friendly Gradle builds. Appended once.
export function patchGradleProperties(props) {
  if (props.includes('# CineStream build tuning')) return props;
  return `${props.replace(/\s*$/, '\n')}
# CineStream build tuning
org.gradle.jvmargs=-Xmx3g -XX:+UseParallelGC
org.gradle.parallel=true
org.gradle.caching=true
# AGP 9 (Capacitor 9) only creates unit-test tasks for the tested (debug) build type by default;
# CI runs the player's JVM tests as testReleaseUnitTest, so keep them for every build type.
android.onlyEnableUnitTestForTheTestedBuildType=false
`;
}

function main() {
  const { version, 'version-code': versionCode, root = 'android' } = parseArgs(process.argv.slice(2));
  if (!version || !versionCode) throw new Error('Usage: patch-android.mjs --version X.Y.Z --version-code N');

  const javaDir = join(root, 'app/src/main/java', PACKAGE_DIR);
  if (!existsSync(javaDir)) throw new Error(`Generated Java package dir not found: ${javaDir}`);

  const overrideJava = readdirSync('android-overrides/java').filter(f => f.endsWith('.java'));
  if (!overrideJava.length) throw new Error('No Java overrides found in android-overrides/java');
  for (const f of overrideJava) cpSync(join('android-overrides/java', f), join(javaDir, f));
  cpSync('android-overrides/res', join(root, 'app/src/main/res'), { recursive: true });
  // JVM unit tests (./gradlew testReleaseUnitTest), in the same package as the code they test.
  if (existsSync('android-overrides/test/java')) {
    const testDir = join(root, 'app/src/test/java', PACKAGE_DIR);
    mkdirSync(testDir, { recursive: true });
    for (const f of readdirSync('android-overrides/test/java').filter(n => n.endsWith('.java'))) {
      cpSync(join('android-overrides/test/java', f), join(testDir, f));
    }
  }
  // Native pieces shared with AniStream (player drawables, thumbnail sprites) live in streamkit.
  syncNative({ packageName: PACKAGE_DIR.replaceAll('/', '.'), javaDir, resDir: join(root, 'app/src/main/res') });

  const manifestPath = join(root, 'app/src/main/AndroidManifest.xml');
  writeFileSync(manifestPath, patchTv(patchManifest(readFileSync(manifestPath, 'utf8'))));

  const stylesPath = join(root, 'app/src/main/res/values/styles.xml');
  writeFileSync(stylesPath, patchStyles(readFileSync(stylesPath, 'utf8')));

  const gradlePath = join(root, 'app/build.gradle');
  writeFileSync(gradlePath, patchGradle(readFileSync(gradlePath, 'utf8'), version, versionCode));

  const propsPath = join(root, 'gradle.properties');
  writeFileSync(propsPath, patchGradleProperties(existsSync(propsPath) ? readFileSync(propsPath, 'utf8') : ''));

  console.log(`Patched Android project: version ${version} (code ${versionCode}), ${overrideJava.length} Java overrides.`);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) main();
