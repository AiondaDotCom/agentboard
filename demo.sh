#!/usr/bin/env bash
cd "$(dirname "$0")"

URL="http://${HOST:-localhost}:${PORT:-3000}"
case "${HOST:-}" in ""|"*"|0.0.0.0|::) URL="http://localhost:${PORT:-3000}" ;; esac

# Start a demo server with its own database and key if none is running
if ! curl -s "$URL/login.html" > /dev/null 2>&1; then
  echo "Starting demo server..."
  npm run build --silent || exit 1
  # An own database: the demo never touches the real board or its admin key
  export DB_PATH="${DB_PATH:-agentboard-demo.db}"
  if [ -z "${ADMIN_API_KEY:-}" ]; then
    ADMIN_API_KEY="admin-$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')"
    export ADMIN_API_KEY
    echo "Sign in with this key while the demo server runs: $ADMIN_API_KEY"
  fi
  node dist/server.js &
  SERVER_PID=$!

  # Wait until server is ready
  for _ in $(seq 1 30); do
    curl -s "$URL/login.html" > /dev/null 2>&1 && break
    sleep 0.5
  done
  echo "Server running (PID $SERVER_PID)"
elif [ -z "${ADMIN_API_KEY:-}" ]; then
  echo "A server is already running at $URL. Set ADMIN_API_KEY to its admin key." >&2
  exit 1
fi

if [ $# -eq 0 ]; then set -- "$URL"; fi
npx tsx demo.ts "$@"
