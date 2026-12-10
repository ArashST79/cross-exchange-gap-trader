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
