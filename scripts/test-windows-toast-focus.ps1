param(
    [string]$WindowTitle = 'ToDoList - Visual Studio Code',
    [long]$TargetHandle,
    [string]$ResultPath,
    [switch]$CheckProtocol
)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ToastFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
}
'@
$editor = @(Get-Process Code | Where-Object { $_.MainWindowTitle -eq $WindowTitle })
if ($editor.Count -ne 1) { throw "Expected one Code window: $WindowTitle (found $($editor.Count))" }
if ($TargetHandle) {
    $hwnd = [IntPtr]::new($TargetHandle)
    if ($editor[0].MainWindowHandle -ne $hwnd) { throw 'Target window changed' }
    if ([ToastFocus]::IsIconic($hwnd)) { [void][ToastFocus]::ShowWindowAsync($hwnd, 9) }
    $activated = [ToastFocus]::SetForegroundWindow($hwnd)
    Start-Sleep -Milliseconds 500
    "SetForegroundWindow=$activated foregroundMatches=$([ToastFocus]::GetForegroundWindow() -eq $hwnd)" |
        Set-Content -LiteralPath $ResultPath
    return
}
$hwnd = $editor[0].MainWindowHandle
if ($hwnd -eq [IntPtr]::Zero) { throw "Window missing: $WindowTitle" }
$scheme = 'skycode-focus-test-' + [guid]::NewGuid().ToString('N')
$key = "HKCU:\Software\Classes\$scheme"
$result = Join-Path $env:TEMP "$scheme.txt"
$appId = (Get-StartApps | Where-Object Name -eq 'Visual Studio Code' | Select-Object -First 1).AppID
if (!$appId) { throw 'VS Code Start menu AppID missing' }
try {
    $command = '"{0}\powershell.exe" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{1}" -WindowTitle "{2}" -TargetHandle {3} -ResultPath "{4}"' -f $PSHOME,$PSCommandPath,$WindowTitle,$hwnd.ToInt64(),$result
    New-Item -Path "$key\shell\open\command" -Force | Out-Null
    Set-Item -LiteralPath "$key\shell\open\command" -Value $command
    New-ItemProperty -LiteralPath $key -Name 'URL Protocol' -Value '' | Out-Null
    if ($CheckProtocol) {
        Start-Process "${scheme}:focus"
        $deadline = (Get-Date).AddSeconds(15)
        while (!(Test-Path -LiteralPath $result) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
        if (!(Test-Path -LiteralPath $result)) { throw 'Protocol handler returned no result' }
        Get-Content -LiteralPath $result
        return
    }
    $until = (Get-Date).AddMinutes(3)
    do {
        if ((Get-Date) -gt $until) { throw 'Timed out waiting for another window' }
        Start-Sleep -Milliseconds 250
        $foreground = [ToastFocus]::GetForegroundWindow()
    } until ($foreground -ne [IntPtr]::Zero -and $foreground -ne $hwnd)
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
    $xml = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]::new()
    $xml.LoadXml("<toast activationType='protocol' launch='${scheme}:focus' duration='long'><visual><binding template='ToastGeneric'><text>Skycode focus test</text><text>Click to open ToDoList</text></binding></visual></toast>")
    $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
    $toast.ExpirationTime = [DateTimeOffset]::Now.AddSeconds(90)
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
    $until = (Get-Date).AddSeconds(95)
    while (!(Test-Path -LiteralPath $result) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 250 }
    if (!(Test-Path -LiteralPath $result)) { throw 'No click result received' }
    Get-Content -LiteralPath $result
} finally {
    if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key -Recurse }
    if (Test-Path -LiteralPath $result) { Remove-Item -LiteralPath $result }
}
