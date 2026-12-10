# Building the Play bundle (AAB)

The Android package is a Trusted Web Activity wrapper around https://taqtaq.onrender.com,
generated with Bubblewrap and built with the Android SDK.

- package id: `com.taqtaq.app`
- minSdk 24, targetSdk 36, compileSdk 36 (Play requires targetSdk 36 for new apps)
- versionName `1.0.1`, versionCode `2`
- built with: JDK 17 (Temurin), Gradle 8.11.1, AGP 8.9.1, build-tools 36.1.0, bundletool 1.18.3
- wrapper library: `com.google.androidbrowserhelper:androidbrowserhelper:2.8.0`

## Build history

| versionName | versionCode | what changed |
| --- | --- | --- |
| 1.0.0 | 1 | first staged build |
| 1.0.1 | 2 | rebuilt after the server migration: per-person admin login with two admin roles, captain trip log and wallet from server trips, per-captain request event trail, tariffs/subscriptions/operations board moved to the server |

The signed bundles live in the private repo `taqtaq-app/taqtaq-keys` under `releases/`:
`taqtaq-1.0.0.aab` (code 1) and `taqtaq-1.0.1-v2.aab` (code 2, 1,576,102 bytes).

## Rebuild

    cd android
    export JAVA_HOME=<jdk17> ANDROID_HOME=<android-sdk>   # platforms;android-36 + build-tools;36.1.0
    ./gradlew --no-daemon :app:bundleRelease
    # app/build/outputs/bundle/release/app-release.aab  (unsigned)
    jarsigner -keystore <upload.keystore> -storepass <pw> -keypass <pw> \
      app/build/outputs/bundle/release/app-release.aab <alias>

The upload keystore and its password are NOT in this repo. They live in the private
repo `taqtaq-app/taqtaq-keys` (android-signing/), with the SHA-256 fingerprint
`68:8C:98:FD:A2:60:54:04:A8:57:E0:E6:58:59:E7:B8:F8:CB:3C:66:54:B0:65:E1:1F:4F:4F:45:B2:DF:3F:4E`.

## App <-> site link

`public/.well-known/assetlinks.json` must keep listing `com.taqtaq.app` with that
SHA-256, and the app's `assetStatements` string points at `https://taqtaq.onrender.com`.
Without both, Android shows the browser address bar inside the app.

## Bumping a release

Change `appVersionCode` (integer, must increase) and `appVersionName` in
`android/twa-manifest.json`, mirror them in `android/app/build.gradle`, rebuild, re-sign.

Note: the TWA opens the live site, so app content changes ship with the site, not with
the bundle. A new bundle is needed only for wrapper changes (icon, name, SDK, permissions).
