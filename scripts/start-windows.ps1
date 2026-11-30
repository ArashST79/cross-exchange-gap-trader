param([switch]$NewAccount)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
try {
    $nodeExe = $null
    $installedNode = Get-Command node -ErrorAction SilentlyContinue
    if ($installedNode) {
        $nodeVersion = & $installedNode.Source -p 'process.versions.node'
        if ([version]$nodeVersion -ge [version]'22.18.0') { $nodeExe = $installedNode.Source }
    }
    $runtimeRoot = Join-Path $projectRoot 'runtime'
    $nodeRoot = Join-Path $runtimeRoot 'node'
    if (-not $nodeExe -and (Test-Path -LiteralPath $nodeRoot)) {
        $cachedNode = Get-ChildItem -LiteralPath $nodeRoot -Filter node.exe -Recurse | Select-Object -First 1
        if ($cachedNode) { $nodeExe = $cachedNode.FullName }
    }
    if (-not $nodeExe) {
        Write-Host 'Preparing Node.js locally for this project (no administrator access needed)...'
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $architecture = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
        $releaseUrl = 'https://nodejs.org/dist/latest-v24.x/'
        $manifest = (Invoke-WebRequest -UseBasicParsing -Uri ($releaseUrl + 'SHASUMS256.txt')).Content
        $match = [regex]::Match($manifest, '(?m)^([a-f0-9]{64})\s+(node-v24\.\d+\.\d+-win-' + $architecture + '\.zip)\s*$')
        if (-not $match.Success) { throw 'Could not find the official Node.js Windows download.' }
        New-Item -ItemType Directory -Path $runtimeRoot -Force | Out-Null
        $archive = Join-Path $runtimeRoot $match.Groups[2].Value
        Invoke-WebRequest -UseBasicParsing -Uri ($releaseUrl + $match.Groups[2].Value) -OutFile $archive
        $actualHash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
        if ($actualHash -ne $match.Groups[1].Value) { throw 'Node.js download checksum did not match. Run setup again to download a fresh copy.' }
        Expand-Archive -LiteralPath $archive -DestinationPath $nodeRoot -Force
        $nodeExe = Join-Path (Join-Path $nodeRoot ([IO.Path]::GetFileNameWithoutExtension($archive))) 'node.exe'
        if (-not (Test-Path -LiteralPath $nodeExe)) { throw 'Node.js extraction did not complete. Run setup again.' }
    }
    if ($NewAccount) { & $nodeExe (Join-Path $PSScriptRoot 'start.mjs') --new-account }
    else { & $nodeExe (Join-Path $PSScriptRoot 'start.mjs') }
    exit $LASTEXITCODE
} catch {
    Write-Host ('Setup: ' + $_.Exception.Message)
    Write-Host 'Check your internet connection and that Google Chrome is installed, then run START-WINDOWS.bat again.'
    exit 1
}
