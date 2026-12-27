#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for runtime_bin in "$HOME/.local/"*/runtime/bin "$HOME/.local/node-current/bin" /opt/homebrew/bin; do
  if [[ -d "$runtime_bin" ]]; then
    export PATH="$runtime_bin:$PATH"
  fi
done

WECOM_BIN="${WECOM_BIN:-$HOME/.local/bin/wecom}"
if [[ ! -x "$WECOM_BIN" ]]; then
  echo "❌ 未找到本机企微桥接 CLI: $WECOM_BIN"
  exit 1
fi

echo "🔍 正在检测企业微信桌面端与 macOS 辅助功能 (AX) 权限..."
STATUS_OUT="$("$WECOM_BIN" status 2>&1 || true)"
echo "$STATUS_OUT" | head -n 5

if echo "$STATUS_OUT" | grep -q "未授权"; then
  echo ""
  echo "⚠️  当前终端尚未获得 macOS 辅助功能权限，无法真实收发企业微信。"
  echo "👉 正在为你打开「系统设置 → 隐私与安全性 → 辅助功能」："
  echo "   1. 勾选「终端 (Terminal)」或你当前使用的终端应用；"
  echo "   2. 勾完后回到本窗口，重新运行: ./scripts/start-wecom-live.sh"
  open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" || true
  exit 1
fi

if [[ ! -f "$ROOT_DIR/bridges/wecom-local-bridge/dist/index.js" ]]; then
  echo "📦 正在编译 wecom-local-bridge..."
  (cd "$ROOT_DIR" && npm --workspace=@echo-relay/wecom-local-bridge run build)
fi

echo ""
echo "✅ AX 权限已就绪！正在启动【企业微信真实收发 + 秒级未读轮询】桥接器..."
echo "   - 实时接入 EchoRelay: ws://127.0.0.1:4100/ws/bridge/wecom-local"
echo "   - 自动屏蔽 OA / 推送 / 广播号，防双前缀，默认受人工审批与熔断保护"
echo "   - 按 Ctrl+C 随时停止"
echo ""

cd "$ROOT_DIR"
export WECOM_BRIDGE_DRY_RUN=false
export WECOM_LIVE_POLL=true
exec node bridges/wecom-local-bridge/dist/index.js
