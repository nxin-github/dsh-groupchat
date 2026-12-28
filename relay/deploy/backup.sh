#!/usr/bin/env bash
# 每日备份 relay 的 state.json，保留 7 天。
# 安装：sudo cp /opt/dsh-groupchat/relay/deploy/backup.sh /etc/cron.daily/dsh-groupchat-backup && sudo chmod +x /etc/cron.daily/dsh-groupchat-backup
set -euo pipefail
DATA_DIR="${RELAY_DATA_DIR:-/opt/dsh-groupchat/relay/data}"
BACKUP_DIR="${BACKUP_DIR:-/opt/dsh-groupchat/backups}"
mkdir -p "$BACKUP_DIR"
[ -f "$DATA_DIR/state.json" ] || exit 0
cp "$DATA_DIR/state.json" "$BACKUP_DIR/state-$(date +%F).json"
find "$BACKUP_DIR" -name 'state-*.json' -mtime +7 -delete
