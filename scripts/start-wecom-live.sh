#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for runtime_bin in "$HOME/.local/"*/runtime/bin "$HOME/.local/node-current/bin" /opt/homebrew/bin; do
  if [[ -d "$runtime_bin" ]]; then
    export PATH="$runtime_bin:$PATH"
  fi
done

cd "$ROOT_DIR"

# Load root .env without overwriting already-exported shell variables
if [[ -f "$ROOT_DIR/.env" ]]; then
  while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
    line="${raw_line#"${raw_line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [[ -z "$line" || "$line" == \#* || "$line" != *=* ]] && continue
    key="${line%%=*}"
    val="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ "$val" == \"*\" && "$val" == *\" ]] || [[ "$val" == \'*\' && "$val" == *\' ]]; then
      val="${val:1:${#val}-2}"
    fi
    if [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] && [[ -z "${!key+x}" ]]; then
      export "$key=$val"
    fi
  done < "$ROOT_DIR/.env"
fi

TRANSPORT="${WECOM_TRANSPORT:-native_ax}"

if [[ "$TRANSPORT" == "external_cli" ]]; then
  WECOM_BIN="${WECOM_BIN:-$HOME/.local/bin/wecom}"
  if [[ ! -x "$WECOM_BIN" ]]; then
    echo "❌ 未找到外部企微 CLI: ${WECOM_BIN}（可省略 WECOM_TRANSPORT 直接使用开源内置 native_ax 模式）"
    exit 1
  fi
  echo "🔍 正在通过外部 CLI 检测企业微信与 macOS 辅助功能权限..."
  STATUS_OUT="$("$WECOM_BIN" status 2>&1 || true)"
  echo "$STATUS_OUT" | head -n 5
  if echo "$STATUS_OUT" | grep -q "未授权"; then
    echo ""
    echo "⚠️  当前终端尚未获得 macOS 辅助功能权限，正在打开系统设置..."
    open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" || true
    exit 1
  fi
else
  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "❌ 企业微信本机桌面桥目前仅支持 macOS（依赖 macOS 辅助功能 AXUIElement）。"
    echo "💡 Windows / Linux 用户请使用飞书官方长连接或企业微信官方自建应用；Windows 桌面端 UIA 探测脚本见 bridges/wecom-local-bridge/native/wecom-uia-inspect.ps1"
    exit 1
  fi

  echo "📦 检查并编译共享模块与 EchoRelay 内置开源 macOS 辅助功能引擎 (wecom-ax)..."
  npm --workspace=@echo-relay/shared run build >/dev/null
  npm --workspace=@echo-relay/wecom-local-bridge run build >/dev/null
  node bridges/wecom-local-bridge/scripts/build-native.mjs --require-native

  AX_BIN="$ROOT_DIR/bridges/wecom-local-bridge/dist/wecom-ax"
  echo "🔍 正在检测企业微信桌面端与 macOS 辅助功能 (AX) 权限..."
  STATUS_JSON="$("$AX_BIN" status 2>&1 || true)"
  echo "$STATUS_JSON" | node -e '
    const raw = require("fs").readFileSync(0, "utf8").trim();
    try {
      const d = JSON.parse(raw);
      console.log("  ", d.status_summary || raw);
      if (!d.running) process.exit(2);
      if (!d.ax_trusted) process.exit(3);
    } catch {
      console.log("  ", raw);
      process.exit(4);
    }
  ' && STATUS_RC=0 || STATUS_RC=$?

  if [[ "$STATUS_RC" -eq 2 ]]; then
    echo ""
    echo "⚠️  请先打开 macOS 企业微信桌面端并登录，再重新运行本脚本。"
    exit 1
  fi
  if [[ "$STATUS_RC" -eq 3 ]]; then
    echo ""
    echo "⚠️  当前终端尚未获得 macOS 辅助功能权限，无法读取或发送企业微信消息。"
    echo "👉 正在打开「系统设置 → 隐私与安全性 → 辅助功能」："
    echo "   1. 勾选「终端 (Terminal)」或你当前使用的终端应用；"
    echo "   2. 勾完后回到本窗口，重新运行: ./scripts/start-wecom-live.sh"
    open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" || true
    exit 1
  fi
fi

echo ""
echo "✅ AX 权限已就绪！正在启动【EchoRelay 开源企业微信本机桥】..."
echo "   - 传输引擎: ${TRANSPORT}（零外部私有依赖 · 断线自动重连）"
echo "   - 实时接入: ${ECHORELAY_SERVER_URL:-ws://127.0.0.1:4100/ws/bridge/wecom-local}"
echo "   - 自动屏蔽 OA / 推送 / 广播号，默认受人工审批与熔断保护"
echo "   - 按 Ctrl+C 随时停止"
echo ""

export WECOM_TRANSPORT="$TRANSPORT"
export WECOM_BRIDGE_DRY_RUN="${WECOM_BRIDGE_DRY_RUN:-false}"
export WECOM_LIVE_POLL=true
exec node bridges/wecom-local-bridge/dist/index.js
