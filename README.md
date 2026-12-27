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

```mermaid
flowchart TB
    subgraph IM["IM 接入层"]
        Feishu["飞书官方应用 (WSClient 长连接)"]
        WeComLocal["企业微信本机桥 (bridges/wecom-local-bridge)"]
        WeComApp["企业微信官方应用 (HTTP 回调 + API)"]
        Extra["可选扩展: QQ OneBot v11 / 个人微信只读桥"]
    end

    subgraph Server["EchoRelay Server (Node 24 · Fastify · :4100)"]
        Ingress["去重 · 3s 连发防抖 · 群聊防插嘴分诊"]
        Retriever["混合检索 (SQLite FTS5 + 向量 RRF + 噪音过滤)"]
        Runtime["推理与润色层 (简单消息单步直出 / 复杂查证只读 Pi Agent 最多 4 轮)"]
        Gate["PolicyGate 确定性风控硬闸 (L1 / L2 / L3 + 在位/静默/熔断)"]
        Dispatch["外发网关 (原子锁 + 幂等键 + 助手代回标识)"]
        Distiller["改稿 Diff 沉淀与规律提炼"]

        Ingress --> Retriever --> Runtime --> Gate --> Dispatch
        Dispatch --> Distiller
    end

    subgraph Storage["本地持久化 (单文件 SQLite)"]
        DB["data/agent_relay.db (消息 / 联系人 / 记忆 / 待办 / 改稿样本 / 审计)"]
    end

    subgraph UI["人工交互端"]
        Web["Web 工作台 (Next.js 15 · :3100 · SSE 实时推送)"]
        Card["飞书手机交互审批卡片"]
    end

    Feishu --> Ingress
    WeComLocal --> Ingress
    WeComApp --> Ingress
    Extra --> Ingress

    Dispatch --> Feishu
    Dispatch --> WeComLocal
    Dispatch --> WeComApp

    Retriever <--> DB
    Ingress --> DB
    Gate --> DB
    Distiller --> DB

    Gate --> Web
    Gate --> Card
    Web --> Dispatch
    Card --> Dispatch
```

## 消息处理与三级风控

```mermaid
flowchart LR
    Msg["收到 IM 消息"] --> Dedup["幂等去重 + 3s 连发合并"]
    Dedup --> Group{"群聊分诊"}
    Group -->|"普通闲聊"| Archive["静默归档入库 (不调模型)"]
    Group -->|"私聊 / @我 / 触发词 / 追问"| Draft["检索引证并起草回复"]
    Draft --> Gate{"PolicyGate 代码硬闸"}

    Gate -->|"资金 / 凭据 / 合同 / 注入 / 重名 / 附件"| L3["L3 红灯拦截: 强制 Web 二次确认"]
    Gate -->|"非白名单 / 低置信 / 办公在位 / 夜间静默"| L2["L2 黄灯草稿: 进收件箱或飞书卡片审批"]
    Gate -->|"白名单 + 高置信 + 低风险"| L1["L1 绿灯缓冲: 默认 8s 倒计时"]

    L1 -->|"超时未撤回"| Send["附带代回前缀并外发"]
    L1 -->|"编辑 / 追发 / 熔断"| L2
    L2 -->|"润色 / 修改后确认"| Send
    L3 -->|"人工核实并勾选确认"| Send
    L1 -.->|"原生端已亲手回复"| Resolved["自动消单并记录风格样本"]
    L2 -.->|"原生端已亲手回复"| Resolved
    Send --> Feedback["写审计日志 + 剥离前缀后沉淀 Diff"]
```

## 平台支持情况

| 平台 | 接入方式 | 状态 | 说明 |
| :--- | :--- | :--- | :--- |
| 企业微信（本机桌面端） | `bridges/wecom-local-bridge` | 可用（macOS） | 通过本机桥接与只读归档接入，自动屏蔽 OA/推送/广播号，默认 `dry-run`，授权辅助功能权限后支持真实收发 |
| 飞书 | `@larksuiteoapi/node-sdk` 长连接 | 可用 | 官方 WebSocket 长连接，无需公网域名或内网穿透；填 `ownerOpenId` 后支持手机端交互审批卡片 |
| 企业微信（官方应用） | 自建应用回调 + 发送 API | 可用 | 适合已有公网回调地址的企业自建应用 |
| QQ（可选） | OneBot v11 正向/反向 WS | 可选扩展 | 兼容 NapCat / LLOneBot，默认仅草稿并带延迟与频控，在设置页折叠收纳 |
| 个人微信（可选） | `bridges/wechat-isolated-bridge` | 物理只读隔离 | 代码层硬拒绝一切自动外发，仅保留消息同步与草稿辅助 |

## 快速开始

### 环境要求

- Node.js `>= 24`（直接使用内置 `node:sqlite`，无需 C++ 编译环境）
- 可选：Docker（用于容器启动）

### 本地启动

```bash
git clone https://github.com/Zhangpingui/echo-relay.git
cd echo-relay
npm install
cp .env.example .env

# 开发模式（同时启动后端 :4100 与前端 :3100）
npm run dev

# 或编译后以生产模式运行
npm run build
npm start
```

打开浏览器访问 `http://127.0.0.1:3100`：

- **接入模型**：进入「设置 → 模型与密钥」，顶部可直接选 DeepSeek、阿里云百炼、硅基流动、OpenAI 或自定义 OpenAI 兼容接口（也支持本地 Ollama），粘贴 API Key 后点「测试并启用」。密钥只保存在本机 SQLite 并掩码展示，不配置也能先用内置 Mock 跑通界面流程。
- **接入飞书（免公网）**：进入「设置 → 消息通道 → 飞书官方应用」，在飞书开放平台创建企业自建应用、开启机器人并配置长连接订阅 `im.message.receive_v1` 后，填入 `App ID` 和 `App Secret` 即可连上。
- **接入企业微信本机桥（macOS）**：可先运行 `npm run bridge:wecom` 以只读干跑模式观察，确认本机辅助功能权限后执行 `./scripts/start-wecom-live.sh` 开启真实收发与秒级未读轮询。

### Docker Compose 启动

```bash
cp .env.example .env
docker compose up -d --build
```

## 日常实用功能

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
│   └── web/                           # Next.js 15 工作台（收件箱、分应用联系人、记忆库、设置中心）
└── bridges/
    ├── wecom-local-bridge/            # 企业微信本机桌面桥（OA 过滤、防双前缀、幂等发送与未读轮询）
    └── wechat-isolated-bridge/        # 个人微信只读物理隔离桥（禁止自动外发）
```

## 相关文档

- [系统架构设计](./docs/01-architecture.md)
- [数据模型与 Bridge 协议](./docs/02-data-schema-and-bridge-protocol.md)
- [路线图与验收说明](./docs/03-implementation-roadmap.md)
- [分阶段 PRD 与测试规范](./docs/sdd/README.md)

## License

[MIT](./LICENSE)
