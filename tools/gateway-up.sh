#!/bin/sh
# 启动本地 free-models-gateway（幂等）
# 用法：sh tools/gateway-up.sh
# 退出码：0 = 网关已就绪；1 = 启动失败或超时

set -u

PORT="${FMG_PORT:-8787}"
BASE="http://127.0.0.1:${PORT}"
LOG_DIR="$HOME/.free-models-gateway/logs"
LOG_FILE="$LOG_DIR/gateway.log"
PID_FILE="$HOME/.free-models-gateway/gateway.pid"

# 网关单文件路径，按顺序取第一个存在的
find_gateway() {
  for p in \
    "/sdcard/DSHA 工作区/free-models-gateway/apps/android/app/app/src/main/assets/gateway.mjs" \
    "/sdcard/Download/DSH-Go/gateway-patched-20261231.mjs"; do
    if [ -f "$p" ]; then
      printf '%s\n' "$p"
      return 0
    fi
  done
  return 1
}

# 探活：能连上 HTTP 就算在跑（401 也算，说明服务已监听）
probe() {
  node -e "
    fetch('${BASE}/api/status')
      .then(r => { console.log(r.status); process.exit(0); })
      .catch(() => { console.log('down'); process.exit(1); });
  " 2>/dev/null | tail -n 1
}

if [ "$(probe)" != "down" ]; then
  echo "网关已在运行"
  exit 0
fi

GW="$(find_gateway)" || {
  echo "错误：找不到 gateway.mjs" >&2
  exit 1
}

mkdir -p "$LOG_DIR" || {
  echo "错误：无法创建日志目录 $LOG_DIR" >&2
  exit 1
}

nohup node "$GW" serve > "$LOG_FILE" 2>&1 &
PID=$!
printf '%s\n' "$PID" > "$PID_FILE"
echo "已启动网关（pid=$PID，日志=$LOG_FILE）"

# 轮询最多 10 秒，每 0.5 秒一次
i=0
while [ $i -lt 20 ]; do
  ST="$(probe)"
  if [ "$ST" != "down" ]; then
    VER="$(node -e "
      fetch('${BASE}/health')
        .then(r => r.text())
        .then(t => {
          try { const j = JSON.parse(t); console.log(j.version || ''); }
          catch (e) { console.log(''); }
        })
        .catch(() => console.log(''));
    " 2>/dev/null | tail -n 1)"
    if [ -n "$VER" ]; then
      echo "网关就绪：端口 ${PORT}，版本 ${VER}（HTTP ${ST}）"
    else
      echo "网关就绪：端口 ${PORT}（HTTP ${ST}）"
    fi
    exit 0
  fi
  i=$((i + 1))
  sleep 0.5
done

echo "错误：网关在 10 秒内未就绪" >&2
echo "--- 日志尾部 ($LOG_FILE) ---" >&2
tail -n 30 "$LOG_FILE" >&2 2>/dev/null
exit 1
