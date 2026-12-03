#!/bin/bash
set -e

# Disable Husky
npm pkg delete scripts.prepare || true

# Install dependencies and build the project
npm ci
npm run build:sdk
npm run notices:check

cd gossip-sdk

# Get the package name and current version from package.json
PACKAGE_NAME=$(jq -r '.name' package.json)
NEW_VERSION=$(jq -r '.version' package.json)
CURRENT_VERSION=$(npm view "$PACKAGE_NAME" version 2>/dev/null || true)

if [ "$CURRENT_VERSION" == "$NEW_VERSION" ]; then
  echo "${PACKAGE_NAME}@${NEW_VERSION} is already published. Skipping."
else
  # The npm token can only stage (npm removes direct publication with tokens in January
  # 2027). The version becomes public once a maintainer approves it on npmjs.com (Staged
  # Packages) or with `npm stage approve`. Needs npm 11.15.0 or later.
  echo "Staging ${PACKAGE_NAME}@${NEW_VERSION}"
  npm stage publish --access public
fi
