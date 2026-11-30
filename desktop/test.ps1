$ErrorActionPreference = 'Stop'
$appPath = Join-Path $PSScriptRoot 'dist\Melody Chat\Melody Chat.exe'
$app = [Reflection.Assembly]::LoadFrom($appPath)
$settings = $app.GetType('ProxySettings', $true)
$flags = [Reflection.BindingFlags]'NonPublic,Static'
$parse = $settings.GetMethod('Parse', $flags)
$load = $settings.GetMethod('Load', $flags)
$save = $settings.GetMethod('Save', $flags)
$profile = [IO.Path]::Combine([IO.Path]::GetTempPath(), 'melody-test-' + [guid]::NewGuid().ToString('N'))

try {
    if ($null -ne $load.Invoke($null, @($profile))) { throw 'A fresh profile must connect directly.' }
    $endpoint = $parse.Invoke($null, @('::1', '7897'))
    if ($endpoint.ToString() -ne '[::1]:7897') { throw 'IPv6 must include brackets in proxy arguments.' }
    $save.Invoke($null, @($profile, $endpoint.PSObject.BaseObject))
    if (-not $endpoint.Equals($load.Invoke($null, @($profile)))) { throw 'The saved proxy did not round-trip.' }
    try {
        $parse.Invoke($null, @('127.0.0.1', '65536'))
        throw 'Invalid proxy port was accepted.'
    } catch {
        if ($_.Exception.GetBaseException() -isnot [FormatException]) { throw }
    }
    $save.Invoke($null, @($profile, $null))
    if ($null -ne $load.Invoke($null, @($profile))) { throw 'Disabling the proxy must restore direct mode.' }
    Write-Output 'Direct mode, proxy persistence, port validation and disabling passed.'
} finally {
    if ([IO.Directory]::Exists($profile)) {
        [IO.File]::Delete((Join-Path $profile 'proxy.txt'))
        [IO.Directory]::Delete($profile)
    }
}

Add-Type -AssemblyName System.Drawing,System.Windows.Forms
$form = [Activator]::CreateInstance($app.GetType('MelodyChat', $true), $true)
$peIcon = [Drawing.Icon]::ExtractAssociatedIcon($appPath)
$windowIcon = [Drawing.Icon]::new($form.Icon, $peIcon.Size)
$actual = $peIcon.ToBitmap()
$expected = $windowIcon.ToBitmap()
try {
    foreach ($point in @([Drawing.Point]::new(8, 8), [Drawing.Point]::new(12, 12), [Drawing.Point]::new(20, 20))) {
        if ($actual.GetPixel($point.X, $point.Y).ToArgb() -ne $expected.GetPixel($point.X, $point.Y).ToArgb()) {
            throw 'The Explorer and title-bar icons must match.'
        }
    }
    $instance = [Reflection.BindingFlags]'NonPublic,Instance'
    $picture = $form.GetType().GetField('portrait', $instance).GetValue($form)
    if ($null -eq $picture.Image -or [Drawing.ImageAnimator]::CanAnimate($picture.Image)) { throw 'Startup must use a static portrait.' }
    if ($null -ne $form.MainMenuStrip -or $app.GetManifestResourceNames() -contains 'MelodyChat.intro.gif') { throw 'The legacy menu and intro must be absent.' }
    if ($app.GetManifestResourceNames() -notcontains 'MelodyChat.ProxySettings.html') { throw 'Offline proxy settings must be included.' }
    Write-Output 'Explorer icon, title-bar icon, static portrait, and offline settings resource passed.'
} finally {
    $expected.Dispose(); $actual.Dispose(); $windowIcon.Dispose(); $peIcon.Dispose(); $form.Dispose()
}
