#!/usr/bin/sh
set -eu

check_host="${LAMPAC_STARTUP_CHECK_HOST:-connectivitycheck.gstatic.com}"
check_url="${LAMPAC_STARTUP_CHECK_URL:-http://connectivitycheck.gstatic.com/generate_204}"
wait_seconds="${LAMPAC_STARTUP_WAIT_SECONDS:-60}"

case "$wait_seconds" in
  ''|*[!0-9]*)
    wait_seconds=60
    ;;
esac

started_at="$(date +%s)"
deadline=$((started_at + wait_seconds))
attempt=0

network_ready() {
  getent ahostsv4 "$check_host" >/dev/null 2>&1 &&
    curl --fail --silent --show-error --max-time 5 --output /dev/null "$check_url"
}

while ! network_ready; do
  attempt=$((attempt + 1))
  now="$(date +%s)"

  if [ "$now" -ge "$deadline" ]; then
    echo "[lampac-startup] Network check did not pass within ${wait_seconds}s; starting Lampac with degraded-network warning."
    break
  fi

  if [ "$attempt" -eq 1 ] || [ $((attempt % 5)) -eq 0 ]; then
    echo "[lampac-startup] Waiting for DNS and upstream connectivity (${check_host}), attempt ${attempt}."
  fi

  sleep 2
done

if network_ready; then
  elapsed=$(( $(date +%s) - started_at ))
  echo "[lampac-startup] DNS and upstream are ready after ${elapsed}s."
fi

exec "$@"
