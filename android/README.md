# Melody Chat for Android

Install `dist/MelodyChat-Android.apk` on an Android 6.0 or later phone or tablet. It opens the production site at `https://melody-chat.meloddy.ccwu.cc/`; an internet connection and an up-to-date Android System WebView are needed. The website handles the chat layout and login. The app keeps its WebView data locally, so keep your recovery key safe.

The WebView permits intercepted network requests only to the HTTPS production origin, including port 443. User-initiated external HTTP(S) links open in an external browser; other schemes and automatic external navigations are blocked. Attachments and avatar uploads use the system file picker. Rotation keeps the current WebView and picker callback, and the keyboard resizes the content.

Downloads, including the site's blob-based attachment downloads, do not have a native handler in this wrapper. Android WebView does not expose every network type (such as WebSockets) to the request interception callback; the site's own Content Security Policy also governs those connections.

## Build on this Windows machine

Install Android SDK platform 36 and build tools 36.0.0, Gradle 8.13, JDK 17 or newer, and Android Gradle Plugin 8.13.2. Set `ANDROID_HOME` to the SDK; the script falls back to `D:\Android\Sdk`. The current script builds offline using the installed Gradle cache:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\android\build.ps1
```

The script creates a persistent release signing key under `%LOCALAPPDATA%\MelodyChat\android-signing`, outside the repository. Its randomly generated password is protected with Windows DPAPI for the current Windows user. Keep a secure, recoverable backup of both the keystore and its password: losing the key prevents installing future updates over this app. The DPAPI password file alone cannot be decrypted by another Windows account or after some Windows recovery operations; securely export the password using the original account before migration. Never commit or distribute the signing files.

The signing key is reused on later builds; the script verifies the APK signature. To run the standalone origin-policy test:

```powershell
New-Item -ItemType Directory -Force android\app\build\origin-test | Out-Null
javac -d android\app\build\origin-test android\app\src\main\java\cc\meloddy\melodychat\OriginPolicy.java android\test\OriginPolicyTest.java
java -cp android\app\build\origin-test cc.meloddy.melodychat.OriginPolicyTest
```
