#!/bin/zsh
cd "${0:A:h}" || exit 1
url=http://127.0.0.1:8787/
ready() { /usr/bin/curl -fsS --max-time 2 "$url" 2>/dev/null | /usr/bin/grep -q 'LBank · Controller'; }
if ! ready; then
  NODE="$(command -v node || true)"
  [[ -x "$NODE" ]] || NODE="$HOME/.n/bin/node"
  [[ -x "$NODE" ]] || { echo "Node.js is missing"; exit 1; }
  label=local.lbank.controller-dashboard
  if /bin/launchctl print "gui/$UID/$label" >/dev/null 2>&1; then
    /bin/launchctl kickstart "gui/$UID/$label"
  else
    /bin/launchctl submit -l "$label" -e "$HOME/Library/Logs/$label.log" -- "$NODE" "$PWD/server.mjs" || exit 1
  fi
  for i in {1..30}; do ready && break; sleep .2; done
fi
ready || { echo 'Could not start the dashboard on port 8787.'; exit 1; }
/usr/bin/open "$url"
