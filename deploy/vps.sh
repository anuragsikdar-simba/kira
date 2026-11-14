#!/usr/bin/env bash
# Runs Kira's server-side chores on the VPS from this machine.
#
#   deploy/vps.sh push                 copy this checkout's code and restart the server
#   deploy/vps.sh pair                 print a one-time code to link a phone or browser
#   deploy/vps.sh node-add "<name>"    link another computer; prints its two .env lines
#   deploy/vps.sh voice-setup          create/update the ElevenLabs agents from the server's .env, then restart
#   deploy/vps.sh status | logs
#
# The server's .env and database live only on the VPS (/opt/kira/app); `push`
# never touches them. Connection settings come from deploy/vps.env:
#   VPS_HOST=root@203.0.113.10
#   VPS_KEY=~/.ssh/some_key
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
[ -f "$here/vps.env" ] || { echo "Create deploy/vps.env with VPS_HOST and VPS_KEY first." >&2; exit 1; }
. "$here/vps.env"
key=$(eval echo "$VPS_KEY")

app=/opt/kira/app
# Kira's own Node 24, as the unprivileged kira user.
as_kira="cd $app && sudo -u kira env PATH=/opt/kira/node/bin:/usr/bin:/bin HOME=/opt/kira"
remote() { ssh -i "$key" -o IdentitiesOnly=yes -o BatchMode=yes "$VPS_HOST" "$@"; }

case "${1:-}" in
  push)
    rsync -az --delete \
      --exclude node_modules --exclude data --exclude .env --exclude node-agent/.env \
      --exclude web/public/assets --exclude deploy/vps.env --exclude .DS_Store \
      -e "ssh -i $key -o IdentitiesOnly=yes -o BatchMode=yes" "$root/" "$VPS_HOST:$app/"
    remote "chown -R kira:kira $app && $as_kira npm ci --no-audit --no-fund --loglevel=error \
      && cd $app && PATH=/opt/kira/node/bin:/usr/bin:/bin npm run --silent service -- install server"
    ;;
  pair) remote "$as_kira npm run --silent pair" ;;
  node-add)
    [ -n "${2:-}" ] || { echo 'Usage: deploy/vps.sh node-add "<computer name>"' >&2; exit 1; }
    # printf %q keeps a name with spaces as one argument on the far side.
    remote "$as_kira npm run --silent node:add -- $(printf '%q' "$2")"
    ;;
  # A newly created agent's id is written to .env, which the server only reads at start.
  voice-setup) remote "$as_kira npm run --silent voice:setup && systemctl restart kira-server" ;;
  status) remote "systemctl is-active kira-server; journalctl -u kira-server -n 5 --no-pager" ;;
  logs) remote "journalctl -u kira-server -n 80 --no-pager" ;;
  *) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
