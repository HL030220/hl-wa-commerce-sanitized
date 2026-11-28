#!/bin/sh
set -eu

HL_CMD="${HL_START_COMMAND:-node}"
HL_SCRIPT="${HL_START_SCRIPT:-/app/scripts/hl.cjs}"
RUN_MIGRATIONS="${HL_RUN_MIGRATIONS:-true}"
RUN_SEED="${HL_RUN_SEED:-true}"

# 严格校验布尔配置，避免拼写错误在生产环境静默触发迁移或演示种子。
case "$RUN_MIGRATIONS" in
  true) "$HL_CMD" "$HL_SCRIPT" --built db:migrate ;;
  false) echo "Skipping database migrations (HL_RUN_MIGRATIONS=false)" ;;
  *)
    echo "Invalid boolean value for HL_RUN_MIGRATIONS: $RUN_MIGRATIONS (expected true or false)" >&2
    exit 1
    ;;
esac

case "$RUN_SEED" in
  true) "$HL_CMD" "$HL_SCRIPT" --built seed ;;
  false)
    # 生产跳过种子时，若配置了共享发布密钥文件，必须确认文件已存在且非空。
    if [ -n "${STOREFRONT_KEY_FILE:-}" ] && [ ! -s "$STOREFRONT_KEY_FILE" ]; then
      echo "STOREFRONT_KEY_FILE is missing or empty while HL_RUN_SEED=false: $STOREFRONT_KEY_FILE" >&2
      exit 1
    fi
    echo "Skipping demo seed (HL_RUN_SEED=false)"
    ;;
  *)
    echo "Invalid boolean value for HL_RUN_SEED: $RUN_SEED (expected true or false)" >&2
    exit 1
    ;;
esac

exec "$HL_CMD" "$HL_SCRIPT" --built start
