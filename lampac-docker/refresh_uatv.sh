#!/bin/bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
exec >> "$DIR/uatv-refresh.log" 2>&1

# Never feed failed/partial HTTP responses or a previous run's /tmp files to
# the generator. Any failure leaves the currently published plugin untouched.
uatv_tmp="$(mktemp -d "${TMPDIR:-/tmp}/lampac-uatv.XXXXXX")"
trap 'rm -f -- "$uatv_tmp/ua.m3u" "$uatv_tmp/big.m3u"; rmdir -- "$uatv_tmp"' EXIT
UA="Mozilla/5.0"
curl --fail --silent --show-error --location --max-time 40 -A "$UA" "https://iptv-org.github.io/iptv/countries/ua.m3u" -o "$uatv_tmp/ua.m3u"
curl --fail --silent --show-error --location --max-time 40 -A "$UA" "https://iptv.org.ua/iptv/ua.m3u" -o "$uatv_tmp/big.m3u"
python3 "$DIR/gen_uatv.py" --source "$uatv_tmp/ua.m3u" --extra-source "$uatv_tmp/big.m3u"
