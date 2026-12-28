# EchoRelay

[![CI](https://github.com/Zhangpingui/echo-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/Zhangpingui/echo-relay/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D24-339933)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

自托管的 IM 自动回复与人工审批工作台，当前优先支持**企业微信**和**飞书**。

收到新消息时，EchoRelay 会结合历史聊天记录和个人经验库拟好草稿：白名单里的低风险消息可以倒计时自动发出，拿不准的或涉及转账、密码、合同的消息会被代码硬闸拦进收件箱，等你润色或修改后再发。你改过的每一条草稿都会记为风格样本，后续拟稿会逐步贴近你的习惯。

## 设计取舍

做这套工具时有四条底线，直接写进了代码而不是靠提示词约束：

1. **风控硬闸在代码层执行，不交给模型投票。** 转账付款、密码与验证码、合同报价、Prompt 注入、同通道重名联系人、未解析的图片/语音/文件，命中任意一条都会被 `PolicyGate` 拦为 `L3`，模型置信度再高也不能自动发送。
2. **Agent 严格只读，不能直接发消息。** 简单问询走单次推理直出；需要跨会话或跨规则查证时才进入 `@earendil-works/pi-agent-core` 只读循环（最多 4 轮），只开放 5 个只读查询工具，没有 shell、写文件和外发权限。外发统一走网关的原子发送锁和代回标识检查。
3. **单机单文件存储，不依赖外部中间件。** 直接用 Node 24 内置的 `node:sqlite`（WAL 模式 + FTS5 全文检索 + 向量 RRF 融合），不需要额外起 Redis、PostgreSQL 或向量数据库。
4. **先把企业微信和飞书跑稳。** 界面和默认配置聚焦在飞书官方长连接和企业微信（官方应用 / macOS 本机桌面桥）；QQ（OneBot v11）和个人微信只读桥保留在仓库中作为可选扩展，默认折叠。

## 整体架构

![EchoRelay 整体架构](./docs/assets/architecture.png)

> 仓库内保留矢量源图（[architecture.svg](./docs/assets/architecture.svg)、[message-flow.svg](./docs/assets/message-flow.svg)）和交互式图谱 [docs/architecture.html](./docs/architecture.html)（克隆到本地后用浏览器打开，GitHub 页面直接点击会显示源码）。

## 消息处理与三级风控

![EchoRelay 消息处理与三级风控](./docs/assets/message-flow.png)

## 平台支持情况

| 平台 | 接入方式 | 状态 | 说明 |
| :--- | :--- | :--- | :--- |
| 企业微信（本机桥） | `bridges/wecom-local-bridge`（Swift `wecom-ax`） | 可用（macOS） | 零外部私有依赖，通过 macOS 官方辅助功能 (`AXUIElement`) 静默读写企业微信 5.x，自动屏蔽 OA/推送/广播号、防同名误发；Windows 同构 UIA 适配见下方路线说明 |
| 飞书 | `@larksuiteoapi/node-sdk` 长连接 | 全平台可用 | 官方 WebSocket 长连接（macOS / Windows / Linux 均原生支持），无需公网域名或内网穿透；填 `ownerOpenId` 后支持手机端交互审批卡片 |
| 企业微信（官方应用） | 自建应用回调 + API | 全平台可用 | 适合已有公网回调地址的企业自建应用（macOS / Windows / Linux 通用） |
| QQ（可选） | OneBot v11 正向/反向 WS | 可选扩展 | 兼容 NapCat / LLOneBot，默认仅草稿并带延迟与频控，在设置页折叠收纳 |
| 个人微信（可选） | `bridges/wechat-isolated-bridge` | 只读隔离 | 代码层硬拒绝一切自动外发，仅保留消息同步与草稿辅助 |

## 快速开始

### 环境要求

- Node.js `>= 24`（macOS / Windows / Linux 通用，直接使用内置 `node:sqlite`，无需 Python 或 C++ 编译环境）
- 可选：Docker（用于容器一键启动）
- 可选（仅 macOS 企业微信本机桥需要）：Xcode 命令行工具（`xcode-select --install`）；如果只用飞书或企业微信官方应用，无需安装

### 本地启动（macOS / Linux / Windows）

```bash
git clone https://github.com/Zhangpingui/echo-relay.git
cd echo-relay
npm install

# macOS / Linux
cp .env.example .env
# Windows PowerShell
# Copy-Item .env.example .env

# 开发模式（首次启动自动编译内部依赖包，同时拉起后端 :4100 与前端 :3100）
npm run dev

# 或全量编译后以生产模式运行
npm run build
npm start
```

> 默认以**干净空库**起步（`ECHORELAY_SEED_DEMO=false`），不会混入模拟联系人；如果你想在零 API Key 状态下直接看示例对话与记忆库效果，把 `.env` 里的 `ECHORELAY_SEED_DEMO` 改为 `true` 再首次启动即可。

打开浏览器访问 `http://127.0.0.1:3100`：

- **接入模型**：进入「设置 → 模型与密钥」，顶部可直接选 DeepSeek、阿里云百炼、硅基流动、OpenAI 或自定义 OpenAI 兼容接口（也支持本地 Ollama），粘贴 API Key 后点「测试并启用」。密钥只保存在本机 SQLite 并掩码展示，不配置也能先用内置 Mock 跑通界面流程。
- **接入飞书（免公网，全平台推荐）**：进入「设置 → 消息通道 → 飞书官方应用」，在飞书开放平台创建企业自建应用、开启机器人并配置长连接订阅 `im.message.receive_v1` 后，填入 `App ID` 和 `App Secret` 即可连上。
- **接入企业微信本机桥（macOS，零外部依赖）**：仓库自带纯开源 Swift 辅助功能引擎 `bridges/wecom-local-bridge/native/wecom-ax.swift`（MIT，随 `npm run build` 自动编译，不修改企微客户端、不破库）。打开企业微信桌面端后直接运行 `./scripts/start-wecom-live.sh`，按提示在 macOS「系统设置 → 隐私与安全性 → 辅助功能」勾选终端即可实时收发与秒级监听未读。也可先用 `WECOM_BRIDGE_DRY_RUN=true ./scripts/start-wecom-live.sh` 安全干跑观察。

### Windows 用户说明

- **开箱即用的功能**：EchoRelay 后端、Web 工作台、模型路由、**飞书官方长连接**、**企业微信官方自建应用**及 Docker 部署在 Windows 上均已原生支持（CI 已纳入 `windows-latest` 自动验证）。
- **关于 Windows 企业微信本机桌面桥**：为避免封号风险，EchoRelay **不采用** DLL 注入或内存 Hook，而是沿用与 macOS `wecom-ax` 同构的官方无障碍路线——Windows **UI Automation (UIA)**，上层 TypeScript 协议、OA 过滤、指纹去重与三级风控完全复用。由于不同版本 Windows 企业微信的 UIA 控件树存在差异，仓库目前先提供了零依赖只读探测脚本（只输出控件类型与长度，不导出聊天正文），欢迎 Windows 企微用户运行以帮助校准选择器：

```powershell
powershell -ExecutionPolicy Bypass -File .\bridges\wecom-local-bridge\native\wecom-uia-inspect.ps1 -Mode status
powershell -ExecutionPolicy Bypass -File .\bridges\wecom-local-bridge\native\wecom-uia-inspect.ps1 -Mode inspect -Depth 4
```

### 桌面端一键安装包（Tauri 2 · macOS / Windows，内置悬浮小图标）

EchoRelay 提供基于 **Tauri 2** 的一体化桌面端（`apps/desktop`），将静态前端、单文件后端与 Node 24 Sidecar（以及 macOS `wecom-ax`）打进单个安装包，**普通用户无需安装 Node.js 或打开终端**：

- **来信非抢焦悬浮小图标**：收到新待办时在屏幕右上角滑出迷你胶囊（默认防窥仅露发件人，不抢当前打字焦点），点击原地展开迷你审批卡（`/overlay`）完成润色、修改、发送或拦下 L1 倒计时；L3 高危消息由前后端双硬闸禁止小窗直接发送，强制跳主窗口二次确认。
- **系统托盘常驻**：支持直接切换「离开托管 / 办公 / 专注」、防窥模式、全局熔断与（macOS）企业微信本机桥。
- **本地自行打包桌面安装包**（需本机已装 Rust 工具链）：

```bash
npm run desktop:web       # 静态导出前端到 apps/web/out
npm run desktop:prepare   # 打包单文件后端与 Node 24 Sidecar
cd apps/desktop && npx @tauri-apps/cli@2 build
```

> 仓库已配置 [release-desktop.yml](./.github/workflows/release-desktop.yml)，推 `v*` Tag 或手动触发 Actions 即可自动产出 macOS `.dmg` 与 Windows `.exe`/`.msi`。开源未购买商业签名证书的安装包在首次打开时可能触发系统安全提示（macOS 右键“打开”/系统设置放行，Windows SmartScreen 点“仍要运行”）。

### Docker Compose 启动

```bash
cp .env.example .env
docker compose up -d --build
```

## 日常实用功能

- **桌面悬浮小图标与快捷审批**：桌面端来消息自动弹出不抢焦点的悬浮胶囊，原地完成确认/润色/拦下/忽略；纯浏览器模式下也提供 `/overlay` 迷你审批页、标签页未读角标与浏览器系统通知保底。
- **联系人按应用分组**：联系人页按「企业微信 / 飞书」分栏与分组展示，支持按私聊/群聊、托管模式筛选，并可对单个联系人直接点「拟草稿」生成回复。
- **群聊防插嘴**：支持仅 `@我`、`@我 + 关键词 + 近期追问`、全量三种策略；无关闲聊只进历史检索库，不生成待办也不消耗模型。
- **原生端回流消单**：如果你自己在手机或桌面 IM 里先手回了消息，工作台对应的待办和倒计时会自动结束，并把你的手回内容记成风格样本。
- **在位切换与夜间静默**：左侧底栏随时切换「办公 / 离开 / 专注」，配合静默时段（如 `22:30–08:30`）和一键全局熔断开关，随时暂停所有自动外发。
- **助手代回标识**：外发前自动附加可配置前缀或后缀（如 `【AI助手代回】`），同时防重复拼接；写风格对比 Diff 前会自动剥离，避免把前缀学进语料里。
- **离线阈值标定**：在「设置 → 校准与日志」或命令行运行 `npm run eval:replay`，会在临时 SQLite 中回放标注样本并给出推荐的 L1 置信度阈值。

## 验证与运维命令

```bash
npm run build          # 编译全部 6 个 workspace
npm run typecheck      # 全量 TypeScript 类型检查
npm test               # 运行全量单元测试与集成测试
npm run test:security  # 运行红队安全与风控硬闸测试
npm run eval:replay    # 运行离线回放与阈值扫描
npm run doctor         # 本机环境、数据库与服务体检
```

## 目录结构

```text
├── .github/workflows/ci.yml           # Node 24 持续集成（build / typecheck / test / security / replay）
├── Dockerfile / docker-compose.yml    # 多阶段容器部署配置
├── scripts/                           # dev.mjs / start-prod.mjs / doctor.mjs / start-wecom-live.sh
├── docs/                              # 架构设计、数据模型、Bridge 协议与分阶段需求/测试文档
├── packages/
│   ├── shared/                        # 领域类型、Zod Schema、OA 过滤与 Bridge WS 协议定义
│   └── agent-runtime/                 # 基于 @earendil-works/pi-ai & pi-agent-core 的受控只读运行时
├── apps/
│   ├── server/                        # Fastify API、SSE、WS 网关、SQLite 存储、检索与风控硬闸
│   ├── web/                           # Next.js 15 工作台（收件箱、/overlay 迷你审批卡、分应用联系人、记忆库、设置中心）
│   └── desktop/                       # Tauri 2 一体化桌面端（系统托盘、非抢焦悬浮小图标、Node 24 Sidecar 监管）
└── bridges/
    ├── wecom-local-bridge/            # 开源 macOS 企业微信原生桥（内置 Swift AXUIElement 引擎 + SQLite 指纹库 + OA 过滤）
    └── wechat-isolated-bridge/        # 个人微信只读物理隔离桥（禁止自动外发）
```

## 相关文档

- [交互式架构图谱（HTML）](./docs/architecture.html)
- [系统架构设计](./docs/01-architecture.md)
- [数据模型与 Bridge 协议](./docs/02-data-schema-and-bridge-protocol.md)
- [路线图与验收说明](./docs/03-implementation-roadmap.md)
- [分阶段 PRD 与测试规范](./docs/sdd/README.md)

## License

[MIT](./LICENSE)
