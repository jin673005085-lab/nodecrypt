$ErrorActionPreference = 'Stop'
$android = $PSScriptRoot
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { 'D:\Android\Sdk' }
$tools = Join-Path $sdk 'build-tools\36.0.0'
$signing = Join-Path $env:LOCALAPPDATA 'MelodyChat\android-signing'
$key = Join-Path $signing 'melody-chat.jks'
$passwordFile = Join-Path $signing 'password.dpapi'
New-Item -ItemType Directory -Force $signing | Out-Null
if ((Test-Path $key) -and !(Test-Path $passwordFile)) { throw 'Signing password is missing; restore it before building.' }
if (!(Test-Path $passwordFile)) {
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $password = [Convert]::ToBase64String($bytes)
    ConvertTo-SecureString $password -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -Encoding ASCII $passwordFile
}
$secure = Get-Content $passwordFile | ConvertTo-SecureString
$env:MELODY_SIGNING_PASSWORD = [System.Net.NetworkCredential]::new('', $secure).Password
try {
    if (!(Test-Path $key)) {
        & keytool -genkeypair -keystore $key -storetype PKCS12 -alias melody-chat -keyalg RSA -keysize 3072 -validity 10000 -dname 'CN=Melody Chat, O=Melody Chat' -storepass:env MELODY_SIGNING_PASSWORD -keypass:env MELODY_SIGNING_PASSWORD
        if ($LASTEXITCODE -ne 0) { throw 'Key generation failed.' }
    }
    Push-Location $android
    try {
        & gradle --offline --no-daemon :app:assembleRelease
        if ($LASTEXITCODE -ne 0) { throw 'Android build failed.' }
    } finally { Pop-Location }
    $dist = Join-Path $android 'dist'
    New-Item -ItemType Directory -Force $dist | Out-Null
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('melody-android-' + [guid]::NewGuid())
    New-Item -ItemType Directory $temp | Out-Null
    $unsigned = Join-Path $temp 'unsigned.apk'
    $aligned = Join-Path $temp 'aligned.apk'
    $signed = Join-Path $temp 'signed.apk'
    $apk = Join-Path $dist 'MelodyChat-Android.apk'
    try {
        Copy-Item (Join-Path $android 'app\build\outputs\apk\release\app-release-unsigned.apk') $unsigned
        & (Join-Path $tools 'zipalign.exe') -f -p 4 $unsigned $aligned
        if ($LASTEXITCODE -ne 0) { throw 'APK alignment failed.' }
        & (Join-Path $tools 'apksigner.bat') sign --ks $key --ks-key-alias melody-chat --ks-pass env:MELODY_SIGNING_PASSWORD --key-pass env:MELODY_SIGNING_PASSWORD --out $signed $aligned
        if ($LASTEXITCODE -ne 0) { throw 'APK signing failed.' }
        & (Join-Path $tools 'apksigner.bat') verify --verbose $signed
        if ($LASTEXITCODE -ne 0) { throw 'APK signature verification failed.' }
        Copy-Item -Force $signed $apk
    } finally { Remove-Item -Recurse -Force $temp }
    Write-Output "Signed APK: $apk"
} finally { Remove-Item Env:MELODY_SIGNING_PASSWORD -ErrorAction SilentlyContinue }
