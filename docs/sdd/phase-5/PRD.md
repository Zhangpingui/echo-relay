# Phase 5 · 产品需求文档（PRD）：Tauri 2 一体化桌面端、常驻悬浮小图标与免切窗快捷审批

- **文档版本**：v1.0（已获机主拍板路线 2 · 冻结执行基线）
- **前置门禁**：Phase 0–4 全量测试、安全红队测试、Ubuntu / Windows / Docker 三路 CI 全部通过。
- **阶段目标**：
  1. 解决“来消息必须手动切去浏览器点 Web 页面”的痛点：新增**系统托盘常驻 + 屏幕角落非抢焦悬浮小图标 + 原地展开迷你审批卡**，2 秒完成确认/润色/拦下/忽略，全程不打断当前写代码/看文档心流；
  2. 通过 **Tauri 2 一体化打包**（静态导出前端 + Sidecar 内置 Node 24 精简运行时与单文件后端 + macOS 内置 `wecom-ax`），让开源用户在 macOS（`.dmg`）和 Windows（`.exe` / `.msi`）上**无需安装 Node.js 或敲命令行，下载双击即可直接体验核心全部功能**（同时完整保留原有 `npm run dev` / `npm start` / Docker 自托管模式）。

---

## 1. 一体化架构设计

```text
┌────────────────────────────────────────────────────────────────────────────┐
│  EchoRelay Desktop App (Tauri 2 · Rust · macOS .dmg / Windows .exe)       │
│                                                                            │
│  ┌─────────────────────┐   ┌────────────────────────────────────────────┐  │
│  │ 系统托盘 / 菜单栏    │   │ 非抢焦悬浮窗 (overlay window)               │  │
│  │ • 未读数字/L3 红点   │   │ • alwaysOnTop + skipTaskbar + focus:false  │  │
│  │ • 办公/离开/专注切换 │   │ • 收缩态: 356×64 迷你胶囊图标               │  │
│  │ • 防窥模式/全局熔断  │   │ • 展开态: 356×400 原地快速审批卡            │  │
│  │ • macOS 企微桥开关   │   │   渲染静态前端 /overlay/index.html         │  │
│  └──────────┬──────────┘   └─────────────────────┬──────────────────────┘  │
│             │                                    │                         │
│  ┌──────────▼──────────┐                         │ 复用同一套 React & SSE  │
│  │ 主工作台窗口 (main)  │                         │                         │
│  │ 渲染静态前端 /       │◄─── L3 / 完整页深链 ────┘                         │
│  │ 支持 ?action=<id>   │     /?action=<id>                                 │
│  └──────────┬──────────┘                                                   │
│             │ HTTP + SSE (动态本机环回端口 127.0.0.1:<port>)                │
│  ┌──────────▼───────────────────────────────────────────────────────────┐  │
│  │ Sidecar: 内置 Node 24 运行时 (echorelay-node)                         │  │
│  │  ├─ resources/server/server.mjs (esbuild 单文件 Fastify+SQLite+Pi)   │  │
│  │  ├─ 数据目录: OS Application Support / %APPDATA%/EchoRelay/          │  │
│  │  └─ (macOS) resources/wecom/wecom-bridge.mjs + wecom-ax (220KB)      │  │
│  └──────────────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────────┘
```

### 核心架构原则
1. **单前端多端复用**：`apps/web` 是 100% 纯客户端 React 应用（零 SSR）。通过 `ECHORELAY_STATIC_EXPORT=true` 产出静态 `out/` 目录供 Tauri 2 直接加载（体积 ~2 MB），同时不破坏原有 `npm run dev` / `npm start` / Docker 模式。
2. **动态端口防冲突**：Tauri 优先分配 `127.0.0.1:4100`，若被本机其他进程占用则自动分配空闲环回端口，并通过 Tauri Command（`get_runtime_config`）与 URL 查询参数向前端安全注入 `apiBaseUrl`，前端所有 API/SSE 统一读取动态基址。
3. **优雅生命周期**：Tauri 启动时拉起 Sidecar 并做 `/api/v1/channels` 健康探测；App 退出（`RunEvent::Exit`）时向 Sidecar 发送终止信号并回收进程，严禁遗留僵尸 Node 进程。
4. **双轨独立演进**：桌面端位于独立目录 `apps/desktop/`，不污染现有 6 个 npm workspace 与 Docker 镜像；原有纯命令行和 Docker 用户零感知、零新增 Rust 依赖。

---

## 2. 交互状态机（悬浮小图标与迷你审批卡）

```text
  [S0 待机态] ──(SSE action.created / L1 buffering 且允许弹窗)──► [S1 迷你悬浮胶囊]
   托盘灰点                                                       356×64 · 右上角滑出
   默认桌面隐藏                                                   绝不抢当前键盘焦点
   (可选常驻半透明小圆球)                                         平台点 + 红点数字 + 防窥/摘要
       ▲                                                               │
       │ (队列清空 / 原生端手回 / 点击关闭 / Esc)                         │ (点击胶囊展开)
       │                                                               ▼
  [S3 队列连审与消隐] ◄──(发送 / 拦下 / 忽略 / 原生消单)── [S2 迷你快速审批卡 (356×396)]
   显示 1s「✓ 已代回」                                     对方原话 + AI 拟稿 + 代回前缀预览
   有下一条自动切 2/N                                       委婉/简短/婉拒 + 一行微调 + ⌘↵发送
   清空后自动缩回 S0                                        L3 红框禁直接发送，强制跳主窗口复核
```

---

## 3. 详细功能需求规格

### FR-50 · 后端桌面摘要协议、通知配置与 L3 服务端二次确认硬闸
- **FR-50.1 轻量摘要接口 `GET /api/v1/tray/summary`**：
  - 支持 `?limit=10`（上限 30），返回 `TraySummary`：
    - `totalActiveCount`、`l1BufferingCount`、`l2PendingCount`、`l3PendingCount`
    - `globalKillSwitch`、`presenceMode`、`inQuietHours`
    - `desktopOverlayEnabled`、`desktopOverlayPinIdle`、`desktopPrivacyMode`、`desktopNotifyL1`、`desktopNotifySound`、`desktopSuppressInFocus`
    - `shouldPopupOverlay: boolean`（服务端统一计算：启用了浮标、存在待展示动作、未处于熔断、未命中专注/静默抑制、且若仅剩 L1 动作时 `desktopNotifyL1 === true`）
    - `items[]`：按优先级（L3 > L1 最先到期 > L2 最新）排序的精简待办项，含 `actionId`、`contactId`、`contactName`、`platform`、`chatType`、`riskLevel`、`status`、`incomingSnippet`（截断至 ≤120 字符）、`selectedDraft`、`bufferSendAt`、`disclosureTag`、`policyHitLabels[]`、`createdAt`。
  - 当 `desktopPrivacyMode === "count_only"` 时，摘要接口中的 `contactName`、`incomingSnippet`、`selectedDraft` 在未展开态展示脱敏占位（`items` 仍可携带 `actionId` 供展开后详情获取，或在摘要字段明确提供 `redactedSummary` 防止未展开态泄露）。
- **FR-50.2 `SystemSettings` 扩展 6 个桌面伴侣字段（持久化 SQLite，向后兼容默认值）**：
  - `desktopOverlayEnabled: boolean`（默认 `true`）
  - `desktopOverlayPinIdle: boolean`（默认 `false`，无消息时桌面隐藏、只在托盘保留小图标；设为 `true` 时边缘常驻半透明小圆球）
  - `desktopPrivacyMode: "full" | "sender_only" | "count_only"`（默认 `"sender_only"`）
  - `desktopNotifyL1: boolean`（默认 `true`）
  - `desktopNotifySound: boolean`（默认 `false`）
  - `desktopSuppressInFocus: boolean`（默认 `true`）
- **FR-50.3 后端 CORS 兼容 Tauri 源**：
  - `DEFAULT_ALLOWED_ORIGINS` 默认允许 `tauri://localhost`、`http://tauri.localhost`、`https://tauri.localhost`（与现有 `127.0.0.1:3100` / `localhost:3100` 一致，仅限本机桌面壳与本地工作台，不放开任意公网源）。

### FR-51 · 通用迷你审批页 `/overlay`、静态导出、深链与浏览器通知保底
- **FR-51.1 动态 API 基址解析（`apps/web/src/lib/api.ts`）**：
  - 按优先级解析 `getApiBaseUrl()`：`window.__ECHORELAY_API_BASE__` → Tauri invoke `get_runtime_config` 注入 → URL 查询参数 `?api=`（仅校验合法本机环回 `127.0.0.1` / `localhost` URL，防止开放重定向注入！）→ `NEXT_PUBLIC_API_BASE_URL` → 默认 `http://127.0.0.1:4100`。
- **FR-51.2 静态导出双模式（`apps/web/next.config.mjs`）**：
  - 当 `ECHORELAY_STATIC_EXPORT === "true"` 时启用 `output: "export"`、`trailingSlash: true`、`images: { unoptimized: true }`，生成 `apps/web/out/` 供 Tauri 2 打包；默认开发/Docker 构建保持标准模式零影响。
- **FR-51.3 独立迷你审批路由 `apps/web/src/app/overlay/page.tsx`**：
  - 双态渲染：
    - **胶囊态（Collapsed Pill, `356×64`）**：平台色点 + 未读数字角标 + 防窥摘要文案（严格遵守 `desktopPrivacyMode`）+ 风险/L1 倒计时标签 + 展开箭头；点击调用宿主 `overlay_set_expanded(true)` 展开卡片。
    - **卡片态（Expanded Card, `356×396`）**：顶部队列切换（`1/N`）、发件人/平台/状态、`Esc` 收起按钮；中部对方原话、AI 拟稿框（可直接编辑，带代回前缀实时预览）、快捷润色胶囊（`委婉` / `简短` / `婉拒`）；底部动作条（L1：立即发送/拦下转草稿；L2：忽略/完整页↗/确认发送 `⌘↵`；L3：红框警示命中红线原因、**禁用发送按钮**、仅保留「去完整工作台二次确认 ↗」和「忽略」）。
  - 实时订阅后端 SSE：收到 `action.created` / `action.updated` / `kill_switch.updated` / `settings.updated` 在 `< 500ms` 内刷新；当外部（Web/手机卡片/原生企微手回）消掉当前动作时自动推进下一条或自动收起窗口。
- **FR-51.4 主工作台深链 `/?action=<actionId>`、浏览器通知保底与桌面设置面板**：
  - 主站解析 `?action=<id>` 自动切至收件箱并选中该待办（同时监听 Tauri `echorelay://open-action` 事件，实现在运行中的主窗口内免刷新直接跳转！）。
  - 浏览器标签页标题同步未读数 `(N) EchoRelay`，并在设置页新增「桌面浮标与通知」分区（可配置 6 项桌面开关 + 开启浏览器系统通知保底）。

### FR-52 · Tauri 2 跨平台桌面壳与 Node 24 Sidecar（`apps/desktop/`）
- **FR-52.1 Sidecar 一键构建脚本（`scripts/prepare-desktop-sidecar.mjs`）**：
  - 用 `esbuild` 将 `apps/server/src/index.ts` 打包为单文件 ESM `apps/desktop/src-tauri/resources/server/server.mjs`（保留 `node:sqlite` 等内置模块为 external，零 `node_modules` 运行时依赖！）；
  - 同步将 `bridges/wecom-local-bridge/src/index.ts` 打包为 `resources/wecom/wecom-bridge.mjs`，macOS 上同时拷贝编译好的 `wecom-ax` 二进制；
  - 将当前架构对应的 Node 24 可执行文件准备为 Tauri externalBin `binaries/echorelay-node-<target-triple>`（支持本地直接复用已安装的 Node 24 二进制或 CI 指定路径）。
- **FR-52.2 系统托盘与双窗口管理（`apps/desktop/src-tauri/src/lib.rs`）**：
  - 单实例锁（`tauri-plugin-single-instance`）：重复双击 App 图标时聚焦已有主窗口，不启动重复实例。
  - 系统托盘图标 + 动态标题/提示（macOS 菜单栏显示未读数，如 `EchoRelay · 2`）+ 右键/点击菜单：打开主工作台、显示/隐藏悬浮小图标、快速切换 `办公 / 离开托管 / 专注`、切换防窥模式、一键全局熔断、（macOS）开启/停止本机企业微信桥与打开辅助功能设置、退出。
  - 关闭主窗口默认最小化到托盘（保持后台继续接消息与弹浮标），点托盘「退出」才真正关闭 Sidecar 并退出程序。
- **FR-52.3 非抢焦悬浮窗（`overlay` 窗口）**：
  - 窗口配置：`decorations: false`、`transparent: true`、`alwaysOnTop: true`、`skipTaskbar: true`、`visibleOnAllWorkspaces: true`、`focus: false`、`visible: false`（启动默认隐藏，仅当 `shouldPopupOverlay === true` 或 `desktopOverlayPinIdle === true` 时定位至主屏右上角显示）。
  - 后台 Rust 状态轮询/监听任务持续同步 `/api/v1/tray/summary` 与 SSE：有新待办触发浮标弹出（不调用 `set_focus()`，保持前台 IDE/文档键盘焦点不被打断）；点击胶囊展开时才允许输入焦点并平滑调整窗口高度。
- **FR-52.4 macOS 一体化企业微信本机桥管理**：
  - App 内置 `wecom-bridge.mjs` 与 `wecom-ax`，托盘菜单提供「启动/停止企业微信本机桥」与「打开系统辅助功能授权」快捷入口，无需终端脚本与 Xcode。

### FR-53 · CI 与跨平台桌面发布流水线
- **FR-53.1 PR/Push CI（`.github/workflows/ci.yml`）**：保持现有 Ubuntu + Windows + Docker 三路验证，并新增 `desktop-check` 校验前端静态导出 + Sidecar bundle 构建 + Rust `cargo check`。
- **FR-53.2 桌面发布流水线（`.github/workflows/release-desktop.yml`）**：支持 `workflow_dispatch` 与 `v*` Tag，自动在 `macos-latest` 与 `windows-latest` 构建带 Node 24 Sidecar 的 `.dmg` 和 `.exe` / `.msi` 安装包并上传 Artifact / Release。

---

## 4. 安全红线与非功能需求

| 编号 | 类别 | 硬性约束 |
| :--- | :--- | :--- |
| **SEC-501** | **L3 服务端强制二次确认硬闸** | 无论请求来自 `/overlay`、桌面端、飞书卡片还是直接调 API，只要 `action.riskLevel === "L3"`，`POST /api/v1/actions/:id/approve` **必须显式传入 `l3Confirmed: true`**，否则服务端直接拒绝并返回 `400`（`L3_CONFIRMATION_REQUIRED`）；`/overlay` 浮窗界面严禁传 `l3Confirmed: true` 且禁用直接发送按钮，强制跳转主工作台复核。 |
| **SEC-502** | **防窥脱敏** | `desktopPrivacyMode` 默认 `"sender_only"`：未展开胶囊仅展示发件人与平台，不暴露聊天正文和草稿；`"count_only"` 隐藏发件人与正文；切换即时持久化生效。 |
| **SEC-503** | **API 源与外链防注入** | 前端 URL `?api=` 覆盖只接受 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`（拒绝任意公网域，防凭证外泄）；Tauri `open_external_url` 仅允许 `http://` / `https://` 交由系统默认浏览器打开，拒绝 `file://` / `javascript:` 等危险协议。 |
| **SEC-504** | **并发双发原子锁** | 浮窗与主窗口同时点发送同一 `actionId` 时，后端原子发送锁保证 IM 侧严格只发出 1 次，另一端返回 `409 Conflict` 并收起浮窗。 |
| **NFR-501** | **非抢焦体验** | 悬浮小图标自动出现时不得抢占前台应用焦点（Tauri `focus: false` + 不主动 `set_focus()`）。 |
| **NFR-502** | **退出零僵尸进程** | Tauri 退出时强制清理内置 Node 24 Sidecar 与可选 WeCom Bridge 子进程，进程表中无残留。 |
| **NFR-503** | **向下兼容零回归** | 原有 `npm run dev`、`npm run build && npm start`、`docker compose up` 和现有全部 90+ 单测与红队安全测试保持 100% 通过。 |

---

## 5. 本阶段明确不做（Out of Scope）

1. 不包含商业付费代码签名证书（Apple Notarization / Windows EV 证书由发布者按需通过 GitHub Secrets 接入，文档写明未签名首次打开说明）；
2. 不在无 Windows 真机企微环境下伪造 Windows `wecom-uia` 实发功能（Windows 安装包开箱支持飞书与企微官方应用，继续保留只读 UIA 探针）；
3. 不将记忆库、审计日志、全量设置塞进迷你悬浮卡。
