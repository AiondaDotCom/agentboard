#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# Install dependencies if needed
if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  npm install
fi

# Build TypeScript
echo "Building..."
npm run build

# First start: create the admin key and show it once in this terminal
node dist/keys.js first-start

# Start server
exec node dist/server.js
