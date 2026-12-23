import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error plain .mjs build script without type declarations
import { patchManifest, patchGradle, patchGradleProperties, patchStyles, patchTv } from './patch-android.mjs';

const manifest = '<manifest>\n    <application>\n        <activity android:name=".MainActivity" />\n    </application>\n</manifest>';
const gradle = 'android {\n  defaultConfig {\n    versionCode 1\n    versionName "1.0"\n  }\n}\n';

test('manifest gets the player activity exactly once', () => {
  const once = patchManifest(manifest);
  assert.equal(once.match(/ExoPlayerActivity/g)?.length, 1);
  assert.equal(patchManifest(once), once);
});

test('player activity supports Picture-in-Picture', () => {
  const out = patchManifest(manifest);
  assert.match(out, /supportsPictureInPicture="true"/);
  assert.match(out, /smallestScreenSize/);
});

test('manifest gets the network-state permission once (downloads pause offline)', () => {
  const out = patchManifest(manifest);
  assert.equal(out.match(/ACCESS_NETWORK_STATE/g)?.length, 1);
  assert.equal(patchManifest(out).match(/ACCESS_NETWORK_STATE/g)?.length, 1);
});

test('manifest gets the install permission once (in-app updates)', () => {
  const out = patchManifest(manifest);
  assert.equal(out.match(/REQUEST_INSTALL_PACKAGES/g)?.length, 1);
  assert.equal(patchManifest(out).match(/REQUEST_INSTALL_PACKAGES/g)?.length, 1);
});

test('manifest gets the download service and its permissions once', () => {
  const out = patchManifest(patchManifest(manifest));
  assert.equal(out.match(/MediaDownloadService/g)?.length, 1);
  assert.match(out, /android:foregroundServiceType="dataSync"/);
  for (const name of ['FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_DATA_SYNC', 'POST_NOTIFICATIONS']) {
    assert.equal(out.match(new RegExp(`android\\.permission\\.${name}"`, 'g'))?.length, 1, name);
  }
});

test('the app is listed on Android TV, once, and still installs on phones', () => {
  const launcher = '<manifest>\n    <application>\n        <activity android:name=".MainActivity">\n            <intent-filter>\n                <category android:name="android.intent.category.LAUNCHER" />\n            </intent-filter>\n        </activity>\n    </application>\n</manifest>';
  const out = patchTv(patchTv(launcher));
  assert.equal(out.match(/LEANBACK_LAUNCHER/g)?.length, 1);
  assert.equal(out.match(/android:banner="@drawable\/tv_banner"/g)?.length, 1);
  assert.equal(out.match(/android:required="false"/g)?.length, 2);
  assert.throws(() => patchTv(manifest), /launcher/);
});

test('manifest restricts cleartext traffic to network_security_config', () => {
  const out = patchManifest('<manifest>\n    <application android:usesCleartextTraffic="true">\n        <activity android:name=".MainActivity" />\n    </application>\n</manifest>');
  assert.match(out, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.ok(!out.includes('android:usesCleartextTraffic="true"'));
});

test('manifest turns Android backup off', () => {
  const out = patchManifest('<manifest>\n    <application android:allowBackup="true">\n        <activity android:name=".MainActivity" />\n    </application>\n</manifest>');
  assert.match(out, /android:allowBackup="false"/);
  assert.ok(!out.includes('android:allowBackup="true"'));
});

test('manifest without </application> fails loudly', () => {
  assert.throws(() => patchManifest('<manifest/>'), /no <\/application>/);
});

test('gradle gets version and media3 once; missing fields fail loudly', () => {
  const out = patchGradle(gradle, '2.0.9', '9');
  assert.match(out, /versionCode 9/);
  assert.match(out, /versionName "2\.0\.9"/);
  assert.equal(out.match(/media3-exoplayer:/g)?.length, 1);
  // The GPU video effects (sharpening, ambient fill) live in media3-effect.
  assert.equal(out.match(/media3-effect:/g)?.length, 1);
  // Earbud / headset play-pause reaches the player through a media session (PlayerSession.java).
  assert.equal(out.match(/media3-session:/g)?.length, 1);
  // The sniffer's every-frame Play nudge needs androidx.webkit in the app module.
  assert.equal(out.match(/androidx\.webkit:webkit:\$androidxWebkitVersion/g)?.length, 1);
  assert.equal(patchGradle(out, '2.0.9', '9'), out);
  // A project patched before a module was added gets just that module.
  const older = out.replace(/^.*media3-session:.*\n/m, '');
  const again = patchGradle(older, '2.0.9', '9');
  assert.equal(again.match(/media3-session:/g)?.length, 1);
  assert.equal(again.match(/media3-exoplayer:/g)?.length, 1);
  assert.throws(() => patchGradle('android {}', '1', '1'), /versionCode not found/);
});

test('gradle.properties tuning is appended once', () => {
  const once = patchGradleProperties('android.useAndroidX=true\n');
  assert.equal(patchGradleProperties(once), once);
  assert.match(once, /org\.gradle\.caching=true/);
  assert.match(once, /android\.onlyEnableUnitTestForTheTestedBuildType=false/);
});

test('the app theme gets the dark background, once', () => {
  const styles = '<resources>\n    <style name="AppTheme.NoActionBar" parent="Theme.AppCompat.DayNight.NoActionBar">\n        <item name="windowActionBar">false</item>\n    </style>\n</resources>';
  const once = patchStyles(styles);
  assert.match(once, /AppTheme\.NoActionBar[^>]*>\s*<item name="android:windowBackground">@color\/app_background<\/item>/);
  assert.equal(patchStyles(once), once);
  assert.throws(() => patchStyles('<resources></resources>'), /AppTheme\.NoActionBar not found/);
});

test('manifest registers the Continue watching widget once', () => {
  const out = patchManifest(manifest);
  assert.equal(out.split('android:name=".ContinueWatchingWidget"').length - 1, 1);
  assert.ok(out.includes('android:resource="@xml/continue_watching_widget"'));
  assert.equal(patchManifest(out), out);
});

test('gradle gets JUnit for the player unit tests unless the template already has it', () => {
  const out = patchGradle(gradle, '2.0.9', '9');
  assert.equal(out.match(/testImplementation "junit:junit:/g)?.length, 1);
  assert.equal(patchGradle(out, '2.0.9', '9'), out);
  const template = gradle + 'dependencies {\n    testImplementation "junit:junit:$junitVersion"\n}\n';
  assert.equal(patchGradle(template, '2.0.9', '9').match(/testImplementation/g)?.length, 1);
});
