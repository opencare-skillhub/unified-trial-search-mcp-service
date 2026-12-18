#!/usr/bin/env bash
set -euo pipefail

# Sync tools/centerwatch-cli and skills/centerwatch-trials into standalone repo
# /Users/qinxiaoqiang/Downloads/centerwatch-cli

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_CLI="${ROOT_DIR}/tools/centerwatch-cli"
SRC_SKILL="${ROOT_DIR}/skills/centerwatch-trials"
DEST_DIR="${1:-/Users/qinxiaoqiang/Downloads/centerwatch-cli}"

mkdir -p "${DEST_DIR}/skills/centerwatch-trials"

rsync -av --delete \
  --exclude='.git/' \
  --exclude='__pycache__/' \
  --exclude='.pytest_cache/' \
  --exclude='*.egg-info/' \
  --exclude='.DS_Store' \
  --exclude='skills/' \
  "${SRC_CLI}/" "${DEST_DIR}/"

rsync -av --delete \
  --exclude='.DS_Store' \
  "${SRC_SKILL}/" "${DEST_DIR}/skills/centerwatch-trials/"

cat > "${DEST_DIR}/.gitignore" <<'EOF'
__pycache__/
*.py[cod]
*.egg-info/
.pytest_cache/
dist/
build/
.DS_Store
EOF

echo "Synced CenterWatch CLI + Skill to ${DEST_DIR}"
