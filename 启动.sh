#!/bin/sh
# Shared launcher for macOS and Linux when Node.js is already available.
# Run npm run setup once to install project dependencies.
cd "$(dirname "$0")" || exit 1
node scripts/launch.js
