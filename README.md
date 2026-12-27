# EchoRelay · 个人自托管多平台 IM Agent 自动回复与人机协同工作台

> 基于 **`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`** 受控只读内核、**Node 24 原生 `node:sqlite`（WAL + FTS5 + 向量 RRF）** 与 **Next.js 15** 构建的开源自托管 IM 托管平台。  
> 坚持 **通道解耦 · 三档置信度分流 · 外部消息零信任 · 代码级确定性硬闸 · 修改即学习**。

---

## 核心特性（Phase 0 ~ Phase 4 全阶段完备）

1. **单机零重型依赖，5 分钟开箱即用**：无需 Redis / PostgreSQL / 外部向量库，单文件 SQLite（Node 24 原生 `node:sqlite`，免 C++ 编译）+ 内置 `MockProvider` 与确定性向量引擎，**零 API Key 即可跑通完整闭环**；同时提供 `Dockerfile` / `docker-compose.yml` 与 `npm run doctor` 一键体检。
2. **个人 API Key (BYOK) & 本地私有模型灵活路由**：
   - 在「通道与设置 → LLM 模型路由」内置 **DeepSeek / 阿里云百炼 / 硅基流动 / OpenAI / 本地 Ollama** 一键模板，支持密码框直填（本地掩码存储）或 `.env` 环境变量注入，逐路由提供 **「测试连通」** 实机延迟探活，并支持按 `work` / `personal` 隐私域绑定不同模型。
3. **90% 快速流水线 + 10% 受控只读 Pi Agent**：
   - 简单问询单次推理秒出草稿；复杂多步查证自动升级至 `@earendil-works/pi-agent-core` 只读循环（硬限 `maxTurns <= 4`），三重白名单门禁仅开放 5 个只读检索工具，**物理隔离 `bash` / `write` / `send`**。
4. **确定性代码硬闸（PolicyGate）+ 并发原子锁 + 全局熔断 + 助手代回标识**：
   - **L1 绿灯缓冲**：白名单 + 高置信 + 低风险 → 进入倒计时缓冲自动发（编辑/润色自动撤回、对方追发新消息自动作废旧缓冲、SQLite 原子 `sending` 锁杜绝并发双发）。
   - **L2 黄灯待确认**：输出 1~3 版候选草稿 + 历史/经验引用依据 + Pi 只读查证轨迹 → 推送极简极客风 Web 工作台或飞书交互审批卡片。
   - **L3 红灯熔断**：资金/垫付、凭据/OTP、合同/报价、Prompt 注入、重名歧义（审批前二次复检）、未解析附件、负向情绪、模型越界回复 → **100% 代码级拦截转人工**。
   - **助手代回标识**：网关外发前确定性附带可配置代回标签（如 `【AI助手代回】` / `【助理代回】`），写入 `style_feedback` Diff 前自动剥离，不污染风格学习。
5. **日常托管体验加固（Phase 4）**：
   - **群聊防插嘴分诊**：支持 `mention_only` / `mention_or_keyword` / `all`、称呼别名与触发词；普通群闲聊静默归档（`group_chatter_archived`），不入待审队列、不消耗 LLM。
   - **原生端回流消待办 + 被动学风格**：当你在手机/桌面原生 IM 亲手回复后，自动将对应待办卡片消为「机主已在原生端回复」（`resolved_by_owner`），并沉淀为 `native_human_reply` Diff 样本。
   - **三态在位切换 + 跨午夜静默时段**：侧边栏一键切换「办公 / 离开 / 专注」，配合 `l1OnlyWhenAway` 与夜间静默窗口（如 `22:30–08:30`）在代码硬闸层约束自动外发。
   - **RAG 去噪与上下文展开 + 混合检索 RRF + 离线阈值标定**：过滤“好的/嗯/ok/收到”低信息量气泡并展开 ±15 分钟相邻上下文；`npm run eval:replay` 网格扫描最优 L1 阈值。
6. **四平台合规解耦接入**：
   - **飞书 Feishu**：官方长连接 `WSClient`（免公网 IP）+ 手机端交互审批卡片（L3 防盲点保护）。
   - **企业微信 WeCom**：支持官方自建应用直连，也支持 [bridges/wecom-local-bridge](./bridges/wecom-local-bridge) 本机非侵入桥接（内置 OA/广播/推送号自动屏蔽、只读历史归档导入、实机 AX 诊断与防双前缀保护，默认 `dry-run`）。
   - **QQ（OneBot v11）**：同时支持主动正向 WS 连接 NapCat / LLOneBot 与反向 WS `/ws/onebot/:channelId`（自回声过滤、`[CQ:at]` 与媒体 L3 拦截、人性化延迟与频控）。
   - **个人微信（只读隔离）**：[bridges/wechat-isolated-bridge](./bridges/wechat-isolated-bridge) 物理禁止一切自动外发（返回 `ISOLATED_READONLY_CHANNEL`），仅做消息同步与草稿辅助，核心仓库零协议破解 / 零 Hook。

---

## 快速开始（Node >= 24）

```bash
# 1. 安装依赖
npm install

# 2. 复制环境变量模板（可选，默认 Mock 模式零配置可直接运行）
cp .env.example .env

# 3. 编译、类型检查、全量测试、红队测试与离线回放标定
npm run build
npm run typecheck
npm test
npm run test:security
npm run eval:replay

# 4. 运行环境与服务自检
npm run doctor

# 5. 一键启动前后端服务
# 后端 API / SSE / WS: http://127.0.0.1:4100
# Web 托管工作台:      http://127.0.0.1:3100
npm run dev      # 开发模式（支持追加 --with-wecom-bridge）
npm start        # 生产编译模式（支持追加 --with-wecom-bridge）
```

打开 `http://127.0.0.1:3100`：
- 点击左侧栏底部 **「快速向导」** 或 **「模拟来信」** 即可体验全部 **9 组预设场景**（L1 缓冲、L2 排期润色、4 连发防抖、Pi 只读多步查证、资金/注入/重名 L3 硬闸、群聊静默归档、原生端手动回复消待办）。
- 点击左侧 **「通道与设置」** 即可填入 DeepSeek / 阿里云百炼 / 硅基流动 / OpenAI / Ollama 配置并一键「测试连通」，或接入飞书 / 企微 / QQ 真实通道。

### Docker Compose 一键部署

```bash
cp .env.example .env
docker compose up -d --build
```

### 可选：单独运行本地外挂桥接器

```bash
# 企业微信本机桥（默认 WECOM_BRIDGE_DRY_RUN=true 安全干跑，已自动屏蔽 OA/广播号）
npm run bridge:wecom

# 确认已在 macOS 系统设置授予辅助功能 (AX) 权限后，切换实发模式：
WECOM_BRIDGE_DRY_RUN=false npm run bridge:wecom

# 个人微信只读物理隔离桥（硬编码拒绝一切自动外发）
npm run bridge:wechat
```

---

## Monorepo 目录结构

```text
├── .github/workflows/ci.yml           # Node 24 自动化 CI（build / typecheck / test / security / replay）
├── Dockerfile / docker-compose.yml    # 多阶段 Node 24 容器化一键部署
├── docs/                              # 架构设计、Schema、Bridge 协议与全阶段 SDD 文档
│   └── sdd/                           # phase-0 ~ phase-4 PRD & TEST-SPEC
├── scripts/                           # dev.mjs / start-prod.mjs / doctor.mjs 运维与自检脚本
├── packages/
│   ├── shared/                        # 共享领域模型、Zod Schema、OA 过滤与 Bridge WS Protocol v1
│   └── agent-runtime/                 # 基于 @earendil-works/pi-ai & pi-agent-core 的受控只读引擎
├── apps/
│   ├── server/                        # Node 24 + Fastify + node:sqlite + RRF + Distiller + Replay + WS
│   └── web/                           # Next.js 15 + Tailwind CSS 极简工作台、诊断面板与 Setup Wizard
└── bridges/
    ├── wecom-local-bridge/            # 企业微信本机外挂桥（OA 过滤 + 双向同步 + 幂等 + 重名/双前缀防护）
    └── wechat-isolated-bridge/        # 个人微信物理只读隔离桥（严禁自动外发）
```
