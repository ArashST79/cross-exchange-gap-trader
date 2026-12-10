$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$desktopPath = [Environment]::GetFolderPath('Desktop')
$shell = New-Object -ComObject WScript.Shell
$shortcutPath = Join-Path $desktopPath 'WEEX Chrome Sign In.lnk'
$shortcut = $shell.CreateShortcut($shortcutPath)
$node = Get-Command node -ErrorAction SilentlyContinue
if ($node) {
    $shortcut.TargetPath = $node.Source
    $shortcut.Arguments = '"' + (Join-Path $PSScriptRoot 'start-weex.mjs') + '"'
} else {
    $shortcut.TargetPath = Join-Path $projectRoot 'START-WEEX-WINDOWS.bat'
}
$shortcut.WorkingDirectory = $projectRoot
$shortcut.Description = 'Open the dedicated WEEX Chrome browser for sign-in. Does not start trading.'
$shortcut.WindowStyle = 1
$chromePath = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
if (Test-Path -LiteralPath $chromePath) { $shortcut.IconLocation = $chromePath + ',0' }
$shortcut.Save()
Write-Output ('Created desktop shortcut: ' + $shortcutPath)
$dashboard = $shell.CreateShortcut((Join-Path $desktopPath 'WEEX Dashboard.lnk'))
if ($node) {
    $dashboard.TargetPath = $node.Source
    $dashboard.Arguments = '"' + (Join-Path $PSScriptRoot 'start-weex-dashboard.mjs') + '"'
} else {
    $dashboard.TargetPath = Join-Path $projectRoot 'START-WEEX-DASHBOARD-WINDOWS.bat'
}
$dashboard.WorkingDirectory = $projectRoot
$dashboard.WindowStyle = 1
$dashboard.Description = 'Open the shared WEEX execution dashboard. Press Start to enable live trading.'
if (Test-Path -LiteralPath $chromePath) { $dashboard.IconLocation = $chromePath + ',0' }
$dashboard.Save()
Write-Output ('Created desktop shortcut: ' + $dashboard.FullName)
