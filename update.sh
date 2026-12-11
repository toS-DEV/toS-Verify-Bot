#!/bin/bash
# toS-Verify-Bot 本番ディレクトリ（git クローン）で実行すると、
# 最新 main を pull して再ビルド・再起動する。
set -uo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$APP_DIR" || { echo "ERROR: $APP_DIR に移動できない"; exit 1; }

LOG_DIR="$HOME/logs/$(date +%Y-%m)"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/verify-bot-update-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$LOG") 2>&1
echo "=== toS-Verify-Bot update $(date '+%Y-%m-%d %H:%M:%S') dir=$APP_DIR ==="

if [ ! -d .git ]; then
  echo "ERROR: git クローンではない（$APP_DIR）。手動で確認してください"
  exit 1
fi
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "ERROR: 追跡ファイルにローカル変更があります。中止します:"
  git status --short
  exit 1
fi

echo "--- git pull ---"
git pull --ff-only || { echo "ERROR: git pull 失敗"; exit 1; }

echo "--- .env 確認 ---"
if [ ! -f .env ] || ! grep -qE '^SESSION_SECRET=.+' .env; then
  echo "ERROR: .env に SESSION_SECRET が設定されていません（未設定だと起動しません）。中止します"
  exit 1
fi

echo "--- 再ビルド・起動 ---"
docker compose up -d --build || { echo "ERROR: docker compose up 失敗"; exit 1; }
sleep 15
docker compose ps
echo "--- ログ末尾 ---"
docker compose logs --tail 40
echo "=== 完了 ==="
