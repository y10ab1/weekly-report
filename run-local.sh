#!/bin/bash
#
# 本機排程用：讀 ~/.config/weekly-report/env，跑 index.js。
# 每週只成功送出一次，cron 可以在週四排多個時段當作補跑（例如電腦晚開機）。
#
# 用法:
#   ./run-local.sh          # 排程執行（本週已送出就跳過）
#   ./run-local.sh --force  # 不管本週是否已送出都再跑一次
#   ./run-local.sh login    # 一次性 Google 登入（需要桌面畫面）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${WEEKLY_REPORT_ENV:-$HOME/.config/weekly-report/env}"
STATE_DIR="$HOME/.local/state/weekly-report"
mkdir -p "$STATE_DIR"

# cron 的 PATH 很短，補上 node
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
export BROWSER_PROFILE="${BROWSER_PROFILE:-$HOME/.local/share/weekly-report/browser}"
# GitHub token 沒寫在 env 檔時用 gh CLI 的登入
if [ -z "${GITHUB_TOKEN:-}" ] && command -v gh >/dev/null; then
  GITHUB_TOKEN="$(gh auth token)"
  export GITHUB_TOKEN
fi

cd "$SCRIPT_DIR"

if [ "${1:-}" = "login" ]; then
  export DISPLAY="${DISPLAY:-:0}"
  # 從 SSH 連進來時沒有 X 授權，借用桌面（GNOME Xwayland）的
  if [ -z "${XAUTHORITY:-}" ]; then
    XAUTHORITY="$(ls "/run/user/$(id -u)"/.mutter-Xwaylandauth.* 2>/dev/null | head -1 || true)"
    [ -z "$XAUTHORITY" ] && XAUTHORITY="$HOME/.Xauthority"
    export XAUTHORITY
  fi
  exec node login.js
fi

WEEK="$(date +%G-W%V)"
MARKER="$STATE_DIR/last-success"
if [ "${1:-}" != "--force" ] && [ "$(cat "$MARKER" 2>/dev/null)" = "$WEEK" ]; then
  echo "$(date '+%F %T') 本週 ($WEEK) 已送出，跳過"
  exit 0
fi

echo "===== $(date '+%F %T') 開始 ====="
node index.js
echo "$WEEK" > "$MARKER"
echo "===== $(date '+%F %T') 完成 ====="
