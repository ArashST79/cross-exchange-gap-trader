# Guest-side bed setup for one bot VPS. Pushed and executed by the controller
# over SSH (EncodedCommand). Idempotent: safe to re-run after a partial boot.
#
# Steps:
#   1. Node.js LTS zip -> C:/gapbot/node (no MSI, no admin dependency)
#   2. Google Chrome enterprise MSI -> silent install (sign-in browser)
#   3. Agent service: NSSM-free scheduled task at boot + immediate start
#
# Parameters (script sets defaults; the controller overwrites via preamble):
#   $NodeVersion, $NodeSha256, $ChromeMsiUrl, $AgentArgs

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$NodeVersion = 'v22.23.5'
$NodeSha256 = '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3'
$ChromeMsiUrl = 'https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi'
$AgentArgs = ''

$Root = 'C:\gapbot'
$NodeDir = Join-Path $Root 'node'
$NodeExe = Join-Path $NodeDir 'node.exe'
$AgentJs = Join-Path $Root 'agent.mjs'
$LogFile = Join-Path $Root 'bed-setup.log'
New-Item -ItemType Directory -Force $Root | Out-Null
Start-Transcript -Path $LogFile -Append | Out-Null

function step($name, $block) {
  Write-Output ("[bed] " + $name)
  & $block
  if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "$name failed with $LASTEXITCODE" }
}

# --- 1. Node.js runtime -----------------------------------------------------
if (!(Test-Path $NodeExe)) {
  $zip = Join-Path $env:TEMP ("node-" + $NodeVersion + "-win-x64.zip")
  step 'node download' { Invoke-WebRequest -Uri ("https://nodejs.org/dist/" + $NodeVersion + "/node-" + $NodeVersion + "-win-x64.zip") -OutFile $zip -UseBasicParsing }
  $hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
  if ($hash -ne $NodeSha256) { throw ("node_sha256_mismatch: " + $hash) }
  step 'node expand' { Expand-Archive -Path $zip -DestinationPath $env:TEMP -Force }
  $inner = Join-Path $env:TEMP ("node-" + $NodeVersion + "-win-x64")
  if (Test-Path $NodeDir) { Remove-Item -Recurse -Force $NodeDir }
  Move-Item $inner $NodeDir
  Remove-Item $zip -Force
}
step 'node verify' { & $NodeExe --version }

# --- 1b. Project bundle -----------------------------------------------------
# Pushed by the controller before this script runs; strip the leading bot/ dir.
$Bundle = Join-Path $Root 'bot.tar.gz'
if (Test-Path $Bundle) {
  step 'project extract' { & tar.exe -xzf $Bundle -C $Root --strip-components=1 }
}

# --- 2. Chrome --------------------------------------------------------------
$chromeExe = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
if (!(Test-Path $chromeExe)) {
  $msi = Join-Path $env:TEMP 'chrome-enterprise.msi'
  step 'chrome download' { Invoke-WebRequest -Uri $ChromeMsiUrl -OutFile $msi -UseBasicParsing }
  step 'chrome install' { Start-Process msiexec.exe -ArgumentList '/i', $msi, '/qn', '/norestart' -Wait -PassThru | Out-Null }
  Remove-Item $msi -Force -ErrorAction SilentlyContinue
}
if (!(Test-Path $chromeExe)) { throw 'chrome_install_missing' }
Write-Output '[bed] chrome present'

# --- 3. Agent as a scheduled task (runs now + at every boot) -----------------
# The agent owns the runner: C:/gapbot/agent.mjs, env from C:/gapbot/.env.
$taskName = 'GapbotAgent'
$action = New-ScheduledTaskAction -Execute $NodeExe -Argument ('"' + $AgentJs + '" ' + $AgentArgs) -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 365)
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
  step 'agent task update' { Set-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null }
} else {
  step 'agent task register' { Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null }
}
step 'agent task start' { Start-ScheduledTask -TaskName $taskName }

Start-Sleep -Seconds 3
$state = (Get-ScheduledTask -TaskName $taskName).State
Write-Output ("[bed] agent task state: " + $state)

# --- 4. Chrome at interactive logon -------------------------------------------
# The runner attaches to a signed-in LBank tab over CDP (CDP_PORT=18800).
# Chrome must run inside the operator's RDP session, so it launches at logon
# with the persistent profile and the futures page. Chrome 136+ only honors
# --remote-debugging-port with a non-default --user-data-dir, which this is.
$chromeTask = 'GapbotChrome'
$chromeAction = New-ScheduledTaskAction -Execute $chromeExe `
  -Argument ('--remote-debugging-address=127.0.0.1 --remote-debugging-port=18800 --no-first-run --no-default-browser-check --user-data-dir=C:\gapbot\chrome-profile https://www.lbank.com/futures/btcusdt') `
  -WorkingDirectory 'C:\Program Files\Google\Chrome\Application'
$chromeTrigger = New-ScheduledTaskTrigger -AtLogOn
$chromeSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 365)
$chromePrincipal = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive
$existingChrome = Get-ScheduledTask -TaskName $chromeTask -ErrorAction SilentlyContinue
if ($existingChrome) {
  step 'chrome task update' { Set-ScheduledTask -TaskName $chromeTask -Action $chromeAction -Trigger $chromeTrigger -Settings $chromeSettings -Principal $chromePrincipal | Out-Null }
} else {
  step 'chrome task register' { Register-ScheduledTask -TaskName $chromeTask -Action $chromeAction -Trigger $chromeTrigger -Settings $chromeSettings -Principal $chromePrincipal -Force | Out-Null }
}
Write-Output '[bed] chrome logon task ready (launches on next interactive logon)'

# --- 5. Dashboard exposure (loopback -> 0.0.0.0:8793) -------------------------
# The dashboard binds loopback; a portproxy + firewall rule make it reachable
# so the operator can watch the journal from outside.
if (!(Get-NetFirewallRule -Name Dash8793 -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name Dash8793 -DisplayName 'Dashboard 8793' -Direction Inbound -Protocol TCP -LocalPort 8793 -Action Allow | Out-Null
}
netsh interface portproxy delete v4tov4 listenport=8793 listenaddress=0.0.0.0 2>$null | Out-Null
netsh interface portproxy add v4tov4 listenport=8793 listenaddress=0.0.0.0 connectport=8793 connectaddress=127.0.0.1
Write-Output '[bed] dashboard port proxy ready'

Stop-Transcript | Out-Null
Write-Output 'BED_SETUP_DONE'
