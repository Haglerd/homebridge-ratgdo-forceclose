#!/bin/bash
# ssh to the Homebridge Pi. Host and key live in the gitignored .claude/pi.local:
#   PI_SSH=user@host
#   PI_KEY=/path/to/private/key
# Usage: ./tools/pi-ssh.sh 'sudo journalctl -u homebridge -n 100'
here="$(cd "$(dirname "$0")/.." && pwd)"
conf="$here/.claude/pi.local"
[ -f "$conf" ] || { echo "missing $conf (PI_SSH=user@host, PI_KEY=/path/to/key)" >&2; exit 2; }
. "$conf"
exec ssh -i "$PI_KEY" -o ConnectTimeout=10 "$PI_SSH" "$@"
