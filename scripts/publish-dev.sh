#!/bin/bash
set -e

# Disable Husky
npm pkg delete scripts.prepare || true

# Install dependencies and build the project
npm ci
npm run build:sdk
npm run notices:check

cd gossip-sdk

# Update the version with a prepatch, preid dev, no git tag, and no commit hooks
npm version --preid dev --no-git-tag-version --no-commit-hooks prepatch

# Use timestamp as package suffix
TIME=$(date -u +%Y%m%d%H%M%S)
sed -i "/version/s/dev.0/dev.$TIME/g" package.json

# Stage the package. The npm token can only stage (npm removes direct publication with
# tokens in January 2027). The version becomes public once a maintainer approves it on
# npmjs.com (Staged Packages) or with `npm stage approve`. Needs npm 11.15.0 or later.
npm stage publish --access public --tag dev
