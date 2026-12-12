#!/usr/bin/env bash
# Starts the s2-lite binary given as $1 on port 8080 and waits until it answers.
set -euo pipefail

chmod +x "$1"
"$1" --port 8080 > /tmp/s2-lite.log 2>&1 &
for _ in $(seq 1 30); do
	if curl -sf http://localhost:8080/health > /dev/null || curl -sf http://localhost:8080/ping > /dev/null; then
		exit 0
	fi
	sleep 1
done
echo "s2-lite did not start" >&2
cat /tmp/s2-lite.log >&2
exit 1
