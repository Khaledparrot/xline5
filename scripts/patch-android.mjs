#!/usr/bin/env node
/* Runs after `npx cap add android` / `npx cap sync android`.
 * Makes three Android-side changes that the web app cannot make for itself:
 *   1. grants the microphone, camera and network permissions in the manifest,
 *   2. turns off cloud backup and cleartext traffic,
 *   3. sets FLAG_SECURE (no screenshots, no thumbnail in the recents screen) and
 *      asks for the mic/camera permissions at startup, so getUserMedia works in
 *      the WebView without a second prompt.
 * Safe to run twice.
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, copyFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

const ANDROID = 'android';
const MANIFEST = join(ANDROID, 'app/src/main/AndroidManifest.xml');

function fail(msg) {
  console.error('[patch-android] ' + msg);
  process.exit(1);
}

if (!existsSync(MANIFEST)) fail('android/app/src/main/AndroidManifest.xml not found — run `npx cap add android` first.');

/* ------------------------------------------------------------- manifest */
let manifest = readFileSync(MANIFEST, 'utf8');
const before = manifest;

manifest = manifest.replace(/android:allowBackup="true"/g, 'android:allowBackup="false"');

// Keep the process alive in the background so the connection is not frozen.
if (!/FOREGROUND_SERVICE/.test(manifest)) {
  manifest = manifest.replace(
    '</manifest>',
    '    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />\n' +
    '    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />\n</manifest>'
  );
}
if (!/KeepAliveService/.test(manifest)) {
  manifest = manifest.replace(
    '</application>',
    '        <service android:name=".KeepAliveService" android:foregroundServiceType="dataSync" android:exported="false" />\n    </application>'
  );
}

// Android 13+ needs an explicit permission to post notifications.
if (!/POST_NOTIFICATIONS/.test(manifest)) {
  manifest = manifest.replace(
    '</manifest>',
    '    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n</manifest>'
  );
}
if (!/android:allowBackup=/.test(manifest)) {
  manifest = manifest.replace('<application', '<application\n        android:allowBackup="false"');
}
if (!/android:usesCleartextTraffic=/.test(manifest)) {
  manifest = manifest.replace('<application', '<application\n        android:usesCleartextTraffic="false"');
}

const PERMISSIONS = [
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
  'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.WAKE_LOCK'
];
const missing = PERMISSIONS.filter((p) => !manifest.includes(`android:name="${p}"`));
if (missing.length) {
  const block = missing.map((p) => `    <uses-permission android:name="${p}" />`).join('\n');
  manifest = manifest.replace('</manifest>', `\n${block}\n</manifest>`);
}
if (!manifest.includes('android.hardware.camera')) {
  manifest = manifest.replace(
    '</manifest>',
    '\n    <uses-feature android:name="android.hardware.camera" android:required="false" />\n</manifest>'
  );
}
if (manifest !== before) {
  writeFileSync(MANIFEST, manifest);
  console.log('[patch-android] manifest updated');
} else {
  console.log('[patch-android] manifest already patched');
}

/* --------------------------------------------------------- MainActivity */
function findMainActivity(dir) {
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      const hit = findMainActivity(p);
      if (hit) return hit;
    } else if (name === 'MainActivity.java' || name === 'MainActivity.kt') {
      return p;
    }
  }
  return null;
}

const javaDir = join(ANDROID, 'app/src/main/java');
const activity = findMainActivity(javaDir);
if (!activity) fail('MainActivity.java/.kt not found under ' + javaDir);

const pkgMatch = readFileSync(activity, 'utf8').match(/^\s*package\s+([\w.]+)/m);
const pkg = pkgMatch ? pkgMatch[1] : 'com.ghostline.chat';

const javaSource = `package ${pkg};

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int GHOSTLINE_PERMISSIONS = 4711;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // No screenshots, no preview thumbnail in the recents screen.
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);

        // Follow the phone's font size setting, capped so nothing is cut off.
        applyFontScale();

        // Keep the room connected while the app is in the background.
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(new Intent(this, KeepAliveService.class));
            } else {
                startService(new Intent(this, KeepAliveService.class));
            }
        } catch (Throwable ignored) {
        }

        // WebRTC inside the WebView can only use the mic and camera once the app holds these.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            String[] wanted = new String[] {
                Manifest.permission.RECORD_AUDIO,
                Manifest.permission.CAMERA,
                Manifest.permission.MODIFY_AUDIO_SETTINGS
            };
            boolean needsAsk = false;
            for (String p : wanted) {
                if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) {
                    needsAsk = true;
                    break;
                }
            }
            if (needsAsk) {
                requestPermissions(wanted, GHOSTLINE_PERMISSIONS);
            }
        }
    }

    private void applyFontScale() {
        try {
            float scale = getResources().getConfiguration().fontScale;
            if (scale < 1f) scale = 1f;
            if (scale > 1.3f) scale = 1.3f;
            int zoom = Math.round(scale * 100f);
            getBridge().getWebView().getSettings().setTextZoom(zoom);
        } catch (Throwable ignored) {
        }
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration config) {
        super.onConfigurationChanged(config);
        applyFontScale();
    }
}
`;

const kotlinSource = `package ${pkg}

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        applyFontScale()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(android.content.Intent(this, KeepAliveService::class.java))
            } else {
                startService(android.content.Intent(this, KeepAliveService::class.java))
            }
        } catch (ignored: Throwable) {
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val wanted = arrayOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA, Manifest.permission.MODIFY_AUDIO_SETTINGS)
            val needsAsk = wanted.any { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
            if (needsAsk) requestPermissions(wanted, 4711)
        }
    }

    private fun applyFontScale() {
        try {
            var scale = resources.configuration.fontScale
            if (scale < 1f) scale = 1f
            if (scale > 1.3f) scale = 1.3f
            bridge.webView.settings.textZoom = Math.round(scale * 100f)
        } catch (ignored: Throwable) {
        }
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        applyFontScale()
    }
}
`;

writeFileSync(activity, activity.endsWith('.kt') ? kotlinSource : javaSource);
console.log('[patch-android] patched ' + activity);

/* ------------------------------------------------------- background service */
// Android freezes a backgrounded app and its socket with it. A foreground service
// keeps the process running, so the room stays connected while the app is away.
const servicePath = join(dirname(activity), 'KeepAliveService.java');
const serviceSource = `package ${pkg};

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

public class KeepAliveService extends Service {
    private static final String CHANNEL = "xline_keepalive";
    private static final int ID = 4712;

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            Notification n;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationManager nm = getSystemService(NotificationManager.class);
                if (nm != null) {
                    NotificationChannel ch = new NotificationChannel(
                        CHANNEL, "xline connection", NotificationManager.IMPORTANCE_MIN);
                    ch.setShowBadge(false);
                    nm.createNotificationChannel(ch);
                }
                n = new Notification.Builder(this, CHANNEL)
                        .setContentTitle("xline")
                        .setContentText("Connected in the background")
                        .setSmallIcon(R.mipmap.ic_launcher)
                        .setOngoing(true)
                        .build();
            } else {
                n = new Notification.Builder(this)
                        .setContentTitle("xline")
                        .setSmallIcon(R.mipmap.ic_launcher)
                        .setOngoing(true)
                        .build();
            }
            startForeground(ID, n);
        } catch (Throwable ignored) {
        }
        return START_STICKY;
    }
}
`;
writeFileSync(servicePath, serviceSource);
console.log('[patch-android] wrote ' + servicePath);


/* ------------------------------------------------------------------ icons */
// The Capacitor template ships its own logo and a white splash. Replace both so
// the installed app looks like an app rather than a demo.
function installIcons(resDir) {
  const src = join(process.cwd(), 'assets', 'android');
  if (!existsSync(src)) {
    console.log('[patch-android] assets/android missing, keeping the default icon');
    return;
  }
  let copied = 0;
  for (const file of readdirSync(src)) {
    if (!file.endsWith('.png')) continue;
    const [folder, name] = file.split('__');
    if (!folder || !name) continue;
    const destDir = join(resDir, folder);
    mkdirSync(destDir, { recursive: true });
    copyFileSync(join(src, file), join(destDir, name));
    copied++;
  }
  writeFileSync(
    join(resDir, 'values', 'ic_launcher_background.xml'),
    '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#0a0c11</color>\n</resources>\n'
  );
  console.log('[patch-android] installed ' + copied + ' icon files');
}

/* --------------------------------------------------------------- splash */
// Dark launch window instead of the white/blue Capacitor splash.
function patchStyles(resDir) {
  const file = join(resDir, 'values', 'styles.xml');
  if (!existsSync(file)) return;
  let xml = readFileSync(file, 'utf8');
  if (xml.includes('windowSplashScreenBackground')) {
    console.log('[patch-android] launch window already dark');
    return;
  }
  xml = xml.replace(
    /<style name="AppTheme\.NoActionBarLaunch"[\s\S]*?<\/style>/,
    '<style name="AppTheme.NoActionBarLaunch" parent="Theme.SplashScreen">\n' +
      '        <item name="android:background">#0a0c11</item>\n' +
      '        <item name="android:windowBackground">#0a0c11</item>\n' +
      '        <item name="android:statusBarColor">#0a0c11</item>\n' +
      '        <item name="android:navigationBarColor">#0a0c11</item>\n' +
      '        <item name="windowSplashScreenBackground">#0a0c11</item>\n' +
      '    </style>'
  );
  writeFileSync(file, xml);
  console.log('[patch-android] dark launch window');
}

installIcons(join('android', 'app', 'src', 'main', 'res'));
patchStyles(join('android', 'app', 'src', 'main', 'res'));
