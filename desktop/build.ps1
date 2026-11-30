$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$version = '1.0.3650.58'
$sdkHash = '911A472128C82AC8BAA0C486C23342CC9DD6E7DC50D754E676726642CA065C60'
$compiler = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$dist = Join-Path $PSScriptRoot 'dist'
$package = Join-Path $dist 'Melody Chat'
[void](New-Item -ItemType Directory -Path $package -Force)
$sdk = Join-Path $dist "webview2-$version.nupkg"
if (-not (Test-Path -LiteralPath $sdk)) {
    $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg"
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile "$sdk.download"
    if ((Get-FileHash -LiteralPath "$sdk.download").Hash -ne $sdkHash) { throw 'WebView2 SDK checksum mismatch.' }
    Move-Item -LiteralPath "$sdk.download" -Destination $sdk
}
if ((Get-FileHash -LiteralPath $sdk).Hash -ne $sdkHash) { throw 'WebView2 SDK checksum mismatch.' }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($sdk)
$files = @()
try {
    foreach ($entry in @('lib/net462/Microsoft.Web.WebView2.Core.dll', 'lib/net462/Microsoft.Web.WebView2.WinForms.dll',
                         'runtimes/win-x64/native/WebView2Loader.dll', 'LICENSE.txt', 'NOTICE.txt')) {
        $target = Join-Path $package ([IO.Path]::GetFileName($entry))
        [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry($entry), $target, $true)
        $files += $target
    }
} finally { $zip.Dispose() }

$app = Join-Path $package 'Melody Chat.exe'
$core = Join-Path $package 'Microsoft.Web.WebView2.Core.dll'
$winForms = Join-Path $package 'Microsoft.Web.WebView2.WinForms.dll'
$icon = Join-Path $PSScriptRoot 'assets/MelodyChat.ico'
$proxySettings = Join-Path $PSScriptRoot 'ProxySettings.html'
& $compiler /nologo /target:winexe /platform:x64 '/optimize+' /codepage:65001 "/out:$app" "/reference:$core" "/reference:$winForms" `
    "/win32icon:$icon" "/resource:$icon,MelodyChat.ico" "/resource:$proxySettings,MelodyChat.ProxySettings.html" `
    (Join-Path $PSScriptRoot 'MelodyChat.cs') (Join-Path $PSScriptRoot 'ProxySettings.cs')
if ($LASTEXITCODE -ne 0) { throw "The compiler exited with code $LASTEXITCODE." }

$readme = Join-Path $package 'README.md'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'README.md') -Destination $readme -Force
$archive = Join-Path $dist 'MelodyChat-Windows-x64.zip'
Compress-Archive -LiteralPath ($files + $app + $readme) -DestinationPath $archive -Force
Get-Item -LiteralPath $archive | Select-Object FullName, Length
