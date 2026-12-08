#!/bin/sh
# Readiness gate for the scale-to-zero container unit: waits until the app answers /api/health.
# Usage: wait-ready.sh HOST:PORT [SECONDS]
addr=$1
limit=${2:-90}
end=$(($(date +%s) + limit))
while :; do
    if curl -fsS -o /dev/null --max-time 2 "http://$addr/api/health" 2>/dev/null; then
        exit 0
    fi
    if [ "$(date +%s)" -ge "$end" ]; then
        echo "Travel Tracker did not answer http://$addr/api/health within ${limit}s" >&2
        exit 1
    fi
    sleep 0.25
done
