# Included by writeShellApplication. The named server survives individual shells.
site_tmux() { tmux -L cns-site -f /dev/null "$@"; }
running() { site_tmux has-session -t capnshell 2>/dev/null; }

site_root() {
  local root="$PWD"
  while [[ "$root" != / ]]; do
    if [[ -f "$root/nix/cns-site.sh" && -f "$root/site/index.html" ]]; then
      cd -P "$root/site"
      return
    fi
    root=${root%/*}
    root=${root:-/}
  done
  echo "Run this command inside the Cap’n Shell checkout." >&2
  exit 1
}

# Let Portless reuse a running proxy. A fresh proxy needs no sudo or trusted CA.
export PORTLESS_UNPRIVILEGED=1 PORTLESS_HTTPS=0 PORTLESS_LAN=0
if [[ $OSTYPE == linux* && -z ${PORTLESS_PORT:-} ]]; then
  limit=/proc/sys/net/ipv4/ip_unprivileged_port_start
  if [[ ! -r $limit || $(<"$limit") -gt 80 ]]; then
    export PORTLESS_PORT=1355
  fi
fi

site_ready() {
  local url
  # Only the child that successfully claimed this route can report its URL.
  url=$(site_tmux show-options -qv -t capnshell @url) || return 1
  [[ -n $url ]] || return 1
  # .localhost works in browsers even on systems without wildcard DNS.
  curl -fs --noproxy '*' --connect-to '::127.0.0.1:' --max-time 1 "$url/" -o /dev/null || return 1
  echo "Cap’n Shell is running at $url/"
}

case "${1:-serve}" in
  serve)
    site_root
    # Portless sets PORT and PORTLESS_URL in the child shell.
    # shellcheck disable=SC2016
    exec portless capnshell --no-worktree --no-stdin bash -c '
      if [[ ${CNS_SITE_DAEMON:-} == 1 ]]; then
        tmux set-option @url "$PORTLESS_URL"
      fi
      exec browser-sync start --server . --files "**/*" --listen 127.0.0.1 --port "$PORT" \
        --no-ui --no-online --no-open --no-notify --no-ghost-mode
    '
    ;;
  start)
    site_root
    if ! running; then
      # Two shells can enter together. Only report an error if neither started it.
      if ! error=$(site_tmux new-session -d -s capnshell -c "$PWD" -e CNS_SITE_DAEMON=1 "$0" serve 2>&1) && ! running; then
        echo "$error" >&2
        exit 1
      fi
    fi
    if [[ $(site_tmux display-message -p -t capnshell '#{session_path}') != "$PWD" ]]; then
      echo "Another checkout is serving capnshell. Run cns-site stop before switching." >&2
      exit 1
    fi
    for ((i = 0; i < 40; i++)); do
      running || break
      if site_ready; then exit 0; fi
      sleep 0.15
    done
    echo "Site startup failed. Run cns-site stop, then cns-site serve to see the server output." >&2
    exit 1
    ;;
  status)
    if running && site_ready; then exit 0; fi
    echo "Cap’n Shell site is offline." >&2
    exit 1
    ;;
  stop)
    if running; then
      site_tmux send-keys -t capnshell C-c
      for ((i = 0; i < 50; i++)); do
        if ! running; then exit 0; fi
        sleep 0.1
      done
      echo "Timed out stopping the site." >&2
      exit 1
    fi
    ;;
  -h|--help)
    echo "Usage: cns-site [start|status|stop|serve]"
    echo "Use start for the background server or serve for foreground logs."
    ;;
  *)
    echo "Usage: cns-site [start|status|stop|serve]" >&2
    exit 2
    ;;
esac
