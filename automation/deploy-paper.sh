#!/usr/bin/env bash
# Deploy the existing project's paper entrypoint to the selected Windows agent.
# Run on the Linux controller. Each invocation performs one bounded paper run.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd)
project="$root/bot"
host=103.125.219.37
key="$root/runtime/bots/bot-202612012059-4073/bot-ed25519"
dest="Administrator@$host"
opts=(-F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=8
      -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$key.known_hosts" -i "$key")
cache="$root/runtime/paper-deployment"
mkdir -p "$cache"
exec 9>"$cache/lock"
flock -n 9 || { echo 'Paper deployment already in progress' >&2; exit 1; }
tmp=$(mktemp -d "$cache/stage.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
ps_run() {
  local encoded
  encoded=$({ echo "\$ProgressPreference = 'SilentlyContinue'"; cat; } | iconv -f UTF-8 -t UTF-16LE | base64 -w0)
  timeout 150 ssh -n -T "${opts[@]}" "$dest" "powershell.exe -NoProfile -NonInteractive -EncodedCommand $encoded"
}
release="run-$(date -u +%Y%m%dT%H%M%SZ)-$(openssl rand -hex 4)"
base='C:/gapbot-paper'
win="$base/$release"
ps_run <<PS
\$ErrorActionPreference='Stop'
New-Item -ItemType Directory -Force '$win' | Out-Null
PS
upload_verified() {
  local file=$1 name=$2 hash
  hash=$(sha256sum "$file" | cut -d' ' -f1)
  printf 'put "%s" "/%s/%s.part"\n' "$file" "$win" "$name" |
    timeout 180 sftp -q -b - "${opts[@]}" "$dest"
  ps_run <<PS
\$ErrorActionPreference='Stop'
if ((Get-FileHash '$win/$name.part').Hash -ne '$hash') { throw 'Upload checksum mismatch' }
Move-Item -LiteralPath '$win/$name.part' -Destination '$win/$name'
PS
  echo "verified $name $hash"
}
version=v22.23.5
url="https://nodejs.org/dist/$version"
curl -fsSL --retry 2 "$url/SHASUMS256.txt" -o "$tmp/sums"
expected=$(awk '$2=="win-x64/node.exe"{print $1}' "$tmp/sums")
[[ $expected =~ ^[0-9a-f]{64}$ ]]
nodepath="$base/node-$version.exe"
present=$(ps_run <<<"if ((Test-Path '$nodepath') -and ((Get-FileHash '$nodepath').Hash -eq '$expected')) { 'yes' }" | tr -d '\r')
if [[ $present != yes ]]; then
  curl -fsSL --retry 2 "$url/win-x64/node.exe" -o "$tmp/node.exe"
  printf '%s  %s\n' "$expected" "$tmp/node.exe" | sha256sum -c -
  upload_verified "$tmp/node.exe" node.exe
  ps_run <<<"\$ErrorActionPreference='Stop'; Move-Item -Force '$win/node.exe' '$nodepath'"
fi
tar -czf "$tmp/paper.tar.gz" -C "$project" src/{run-paper,run-shadow,strategy,universe,paper,status-worker}.mjs src/live/{cycle-retries,cycle-entry,jump-gap-entry,multi-window-signals,confirmed-jump-signals}.mjs
upload_verified "$tmp/paper.tar.gz" paper.tar.gz
ps_run <<PS
\$ErrorActionPreference='Stop'
Set-Location '$win'
tar.exe -xzf paper.tar.gz
if (\$LASTEXITCODE) {throw 'Extraction failed'}
\$p=Start-Process '$nodepath' -WorkingDirectory '$win' -ArgumentList 'src/run-paper.mjs 35 paper.jsonl -' -PassThru -RedirectStandardError stderr.log -RedirectStandardOutput stdout.log
\$null=\$p.Handle
if (!\$p.WaitForExit(100000)) { \$p.Kill(); throw 'Paper process timed out' }
if (!(Test-Path paper.jsonl)) { Get-Content stderr.log -Tail 12; throw 'Missing paper journal' }
\$rows=@(Get-Content paper.jsonl | ForEach-Object { ConvertFrom-Json \$_ })
\$beats=@(\$rows | Where-Object event -eq heartbeat)
\$summary=\$rows | Where-Object event -eq summary | Select-Object -Last 1
\$books=(\$beats | Measure-Object bookUpdates -Sum).Sum
[pscustomobject]@{release='$release';pid=\$p.Id;exitCode=\$p.ExitCode;mode=\$summary.mode;heartbeats=\$beats.Count;bookUpdates=\$books;errors=\$summary.errorCount} | ConvertTo-Json -Compress
if (\$p.ExitCode -ne 0 -or \$summary.mode -ne 'paper' -or \$beats.Count -lt 1 -or \$books -lt 1) { throw 'Paper run health check failed; inspect the release journal' }
PS
