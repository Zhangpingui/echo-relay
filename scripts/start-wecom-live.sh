#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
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

if [[ "$(uname -s)" == "Darwin" && "$TRANSPORT" != "native_ax" ]]; then
  echo "macOS 只使用 native_ax。运行 npm run wecom:unify -- check 检查旧工具接入状态。"
  exit 1
fi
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
    echo "❌ 此启动脚本仅适用于 macOS（依赖 macOS 辅助功能 AXUIElement）。"
    echo "💡 Windows / Linux 用户请使用飞书官方长连接或企业微信官方自建应用；Windows 桌面桥请通过 PowerShell 运行 npm run bridge:wecom"
    exit 1
  fi

  echo "📦 检查并编译共享模块与 EchoRelay 内置开源 macOS 辅助功能引擎 (wecom-ax)..."
  STATUS_JSON="$(node --import tsx bridges/wecom-local-bridge/scripts/prepare-live.mjs)"
  echo "$STATUS_JSON" | node -e '
    const raw = require("fs").readFileSync(0, "utf8").trim();
    try {
      const d = JSON.parse(raw);
      if (!d.ok) console.log("未取得有效的进程状态");
      if (!d.ok) process.exit(4);
      if (!d.running) process.exit(2);
      if (!d.ax_trusted) process.exit(3);
    } catch {
      process.exit(4);
    }
  ' && STATUS_RC=0 || STATUS_RC=$?

  if [[ "$STATUS_RC" -eq 4 ]]; then
    echo "当前无法取得本机执行权或未收到有效的状态报告。"
    exit 1
  fi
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
echo "   - 连接已配置的本机企微网关"
echo "   - 自动屏蔽 OA / 推送 / 广播号，默认受人工审批与熔断保护"
echo "   - 按 Ctrl+C 随时停止"
echo ""

export WECOM_TRANSPORT="$TRANSPORT"
export WECOM_BRIDGE_DRY_RUN="${WECOM_BRIDGE_DRY_RUN:-true}"
export WECOM_LIVE_POLL=true
exec node bridges/wecom-local-bridge/dist/index.js
