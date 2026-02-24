#!/bin/bash
# Build script for NanoClaw Discord

set -e  # Exit on any error

echo "Building NanoClaw Discord..."

# Clean previous build
rm -rf dist/

# Compile TypeScript
npx tsc

echo "Build completed successfully!"
echo "Run 'npm start' to start the application"