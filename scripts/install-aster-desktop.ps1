$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$desktopPath = [Environment]::GetFolderPath('Desktop')
$shell = New-Object -ComObject WScript.Shell
$node = Get-Command node -ErrorAction SilentlyContinue
$dashboard = $shell.CreateShortcut((Join-Path $desktopPath 'Aster Dashboard.lnk'))
if ($node) {
    $dashboard.TargetPath = $node.Source
    $dashboard.Arguments = '"' + (Join-Path $PSScriptRoot 'start-aster.mjs') + '"'
} else { $dashboard.TargetPath = Join-Path $projectRoot 'START-ASTER-WINDOWS.bat' }
$dashboard.WorkingDirectory = $projectRoot
$dashboard.Description = 'Aster dashboard on http://127.0.0.1:8798/. Starts monitoring only.'
$dashboard.WindowStyle = 1
$dashboard.Save()
$chromePath = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
if (-not (Test-Path -LiteralPath $chromePath)) { $chromePath = Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe' }
if (Test-Path -LiteralPath $chromePath) {
    $signIn = $shell.CreateShortcut((Join-Path $desktopPath 'Aster Sign In.lnk'))
    $signIn.TargetPath = $chromePath
    $signIn.Arguments = 'https://www.asterdex.com/en/api-wallet'
    $signIn.Description = 'Open official Aster Pro API sign-in. No remote-debugging browser required.'
    $signIn.Save()
}
Write-Output 'Created Aster Dashboard and Aster Sign In desktop shortcuts.'
