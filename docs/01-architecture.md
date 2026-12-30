# 01 · 系统架构与安全设计规范（TypeScript + Pi Agent 内核版）

> **项目定位**：个人自托管、面向开源分发的多平台 IM Agent 自动回复与人机协同托管 Web 平台。  
> **技术路线**：全栈 TypeScript Monorepo（Node 24 原生 `node:sqlite` + `@earendil-works/pi-agent-core` / `@earendil-works/pi-ai` + Next.js）。  
> **核心理念**：通道解耦、单机零重型依赖、90% 确定性流水线 + 10% 受控只读 Agent、三档置信度分流、外部消息零信任、修改即学习。

---

## 1. 设计原则与关键取舍

| 维度 | 选定方案 | 放弃的方案与原因 |
| :--- | :--- | :--- |
| **部署与分发形态** | 个人单机自托管。开发时运行 `npm ci` 和 `npm run dev`，部署时参考 [README](../README.md) | 本地 SQLite 保存会话。接入外部模型或审批通道后，相关上下文会发送给已配置的服务 |
| **前后端技术栈** | **全栈 TypeScript Monorepo**（`apps/server` + `apps/web` + `packages/shared`） | 放弃双语言栈：单运行时对开源用户最友好，前后端与桥接器 100% 共享类型，直接原生复用 Pi Agent 生态 |
| **Agent 底座选型** | 基于 **`@earendil-works/pi-ai` + `@earendil-works/pi-agent-core`**（v0.74+ 官方新命名空间）二开 | **严禁直接套用 `pi-coding-agent` 默认工具集**（其内置 `read/write/edit/bash` 面向本地写代码，接外部 IM 存在严重越权风险） |
| **存储与检索** | **Node 24 原生 `node:sqlite`（WAL + FTS5 全文 + 轻量向量表）** | 零外部数据库依赖，且避免 `better-sqlite3` 跨平台 C++ 编译报错；Repository 层抽象保留未来扩展 Postgres 能力 |
| **模型接入策略** | 复用 **`@earendil-works/pi-ai`** 统一多厂商流式接口（BYOK + 本地 Ollama），支持**按通道绑定模型路由** | 工作渠道（企微/飞书）可强制路由到本地 Ollama 或授权模型，避免把公司机密发往公有云 |
| **多 IM 合规隔离** | 内置官方/标准协议适配器 + 独立 **`Bridge WS Protocol`** 供桌面桥外挂 | 开源核心仓库绝不内置微信/QQ 破解 Hook 代码，规避封号与开源合规风险 |

---

## 2. 基于 Pi Agent 内核二开的边界设计（重点）

本项目不是“把外部聊天直接塞给通用 Coding Agent”，而是把 Pi 的极简内核改造成 **受控只读 IM 协同引擎（`packages/agent-runtime`）**：

1. **双档推理策略（Workflow 为主，Agent 按需升级）**：
   - **快速通道（~90% 日常简单消息）**：经防抖合并与确定性历史检索后，直接调用 `@earendil-works/pi-ai` 做 **1 次结构化推理**生成草稿，追求 1~2 秒低延迟与低成本。
   - **受控只读 Agent 通道（~10% 复杂多步查证消息）**：当快速分流判定消息需要跨多段历史核对、查附件摘要或对比多条经验规则时，唤醒 `@earendil-works/pi-agent-core` 的 `Agent` 事件循环，硬性限制 `maxTurns <= 4`。
2. **工具白名单严格只读**：
   - 清空所有文件写入、Shell 执行与外发动作工具。
   - 仅注册只读检索工具：`search_chat_history`、`get_recent_thread`、`get_contact_profile`、`search_memories`、`search_style_feedback`。
   - Agent 的唯一合法终点是产出结构化草稿（含置信度、不确定原因、引用证据 ID），**绝无权直接发消息或改策略**。
3. **利用 `pi-agent-core` 的 `AgentMessage` 与 `convertToLlm` 钩子**：
   - 内部消息流保留通道 ID、隐私域（`work`/`personal`）、发送者消歧标记、防抖批次等业务元数据。
   - 在 `convertToLlm` 转换层统一做 **零信任围栏封装**（将外部消息包裹进 `<untrusted_im_message>` 数据块），并过滤跨隐私域的敏感上下文。
4. **复用 Pi 风格的分层上下文压缩与可扩展人设包**：
   - 长会话自动做上下文摘要压缩；个人回复风格、行业术语与 FAQ 规则可作为轻量扩展包加载与分享。

---

## 3. 五层总体架构

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  1. 接入适配层 (Adapters & External Bridges)                                  │
│  [内置] Simulator模拟器 | Feishu 官方 WS | WeCom 官方应用 | (后期)OneBot v11   │
│  [外挂] Bridge WS Protocol ◄── 本机企微 wecom-bridge / 桌面辅助桥(按需隔离)     │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  2. 标准化与防抖层 (Ingestion, Dedup & Debounce)                              │
│  • 统一消息模型（packages/shared）+ (channel_id, external_msg_id) 幂等去重     │
│  • 连发防抖聚合器：3~8s 窗口将同一发送者连续多条气泡合并为一轮意图               │
│  • 重名联系人二因子校验 + 非文本消息降级策略（未解析附件直转人工）               │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  3. 受控 Agent 记忆、推理与润色核心 (packages/agent-runtime · Pi Core)         │
│  • 零信任围栏（convertToLlm）：<untrusted_im_message> 隔离 + 注入模式识别      │
│  • 快模型初筛（pi-ai）：是否需回复 / 简单直出 vs 唤醒只读 Agent / 风险初标      │
│  • 四层记忆检索：短期上下文 + 联系人画像 + 历史混合检索(FTS5+向量) + 经验规则   │
│  • 只读 Agent 循环（pi-agent-core，≤4步）+ 润色引擎：出草稿 + 证据 ID + 置信度  │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  4. 代码级策略硬闸 (Deterministic PolicyGate — 绝不依赖 Prompt 自觉)           │
│  • L1 绿灯：白名单 + 高置信 + 低风险 + 非免打扰 → 进入 5~10s 缓冲倒计时后直发   │
│  • L2 黄灯：非白名单 / 中置信 / 需排期拍板 → 推入人机审批队列 + 离线强提醒      │
│  • L3 红灯：资金/转账/承诺/冲突/重名/注入/高风控通道 → 强制熔断，仅生成参考稿   │
└────────────────────────────────────┬─────────────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  5. Web 工作台 & 人机协同进化闭环 (apps/web · Next.js + SSE + 移动审批)        │
│  • 统一收件箱 / 待审批队列 / 一键润色栏（更委婉·更干练·正式·婉拒·口语改写）     │
│  • 手机端离线审批（飞书自建应用交互卡片 / PWA Web Push / Bark）                 │
│  • 修改 Diff 采集：AI 原稿 → 机主终稿，自动沉淀为个人风格样本与经验库           │
│  • 全局一键熔断开关（Kill Switch）+ 全链路审计日志                             │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 4. 四层记忆与“越用越像你”闭环

1. **短期工作记忆（Working Context）**：当前会话最近 N 条消息 + 本轮防抖聚合后的完整表达。
2. **联系人画像与策略（Contact Profile & Policy）**：
   - 身份关系（上级/同事/客户/朋友/群聊）、称呼习惯、语气预设、托管等级（`auto`/`draft`/`observe`/`mute`）、禁忌话题。
   - 重名联系人强制绑定 `disambiguation_hint`（部门/副标题/备注），无法唯一匹配时直接触发 `L3` 拦截。
3. **长期情节记忆（Episodic History）**：
   - 所有消息通过 Node 24 原生 `node:sqlite` 落盘，启用 **FTS5 trigram 全文检索 + 轻量向量检索** 双路混合召回 + 时间衰减加权，返回精确 `message_id` 作为草稿引用依据。
4. **程序化经验与风格样本（Playbook & Style Feedback）**：
   - 显式规则库（FAQ / 硬规则 / 临时日程）+ 隐式改稿样本（记录 `ai_original_draft → human_final_text` 与润色标签），后续起草同类联系人回复时自动检索 Top-K 样本做风格对齐。

---

## 5. 安全红线与确定性硬闸（Deterministic PolicyGate）

全部以 **TypeScript 确定性代码** 在发信前强制执行，优先级高于任何 LLM / Pi Agent 输出：

1. **全局一键熔断（Global Kill Switch）**：开启后所有通道瞬间锁死为仅草稿，物理阻断自动外发。
2. **高风险意图硬拦截（L3 强制人工）**：
   - 资金相关：转账、垫付、打款、红包、收款码、金额承诺、借钱、报销审批。
   - 契约与隐私：账号密码、验证码、合同签字、对外正式报价、内部敏感文档外发。
   - 情绪冲突与附件盲区：负向情绪冲突、未解析图片/加密文件/合并转发/小程序卡片。
3. **Prompt 注入与工具隔离**：
   - `convertToLlm` 强制把外部文本装进 `<untrusted_im_message>` 围栏；正则+规则引擎先扫典型注入模式。
   - Pi Agent 仅挂载只读工具，绝不注册外发或改策略工具。
4. **频控、防抖重入与隐私域隔离**：
   - 单联系人频控 + 每小时外发上限；缓冲倒计时内对方再发新消息立即取消旧草稿重新合并。
   - `privacy_domain`（`work` vs `personal`）默认严格隔离记忆检索与模型端点路由。

---

## 6. 开源 Monorepo 目录结构（`npm` Workspaces）

```text
.
├── package.json                       # npm monorepo 根配置（一键启动 dev / test / build）
├── package-lock.json
├── README.md                          # 5 分钟快速启动说明 + 安全与合规声明
├── docker-compose.yml                 # 可选一键容器化部署
├── docs/                              # 架构、Schema、Bridge 协议与路线图文档
├── packages/
│   ├── shared/                        # 共享 TS 类型（消息、Action、联系人、Bridge 协议、Policy）
│   └── agent-runtime/                 # 基于 @earendil-works/pi-ai + pi-agent-core 的受控 IM 引擎
│       ├── src/
│       │   ├── model-router.ts        # 多模型/本地 Ollama 路由 + Mock Provider（无 Key 可测）
│       │   ├── tools.ts               # 严格只读工具集（search_history / memories / profile）
│       │   ├── fencing.ts             # convertToLlm 零信任围栏与隐私域过滤
│       │   ├── drafter.ts             # 简单直出 + 复杂只读 Pi Agent Loop（≤4 步）
│       │   └── polisher.ts            # 多风格快捷润色 + 自然语言口语改写引擎
│       └── test/
├── apps/
│   ├── server/                        # Node 24 + Fastify/Hono 服务端
│   │   ├── src/
│   │   │   ├── db/                    # node:sqlite WAL + FTS5 迁移与 Repository
│   │   │   ├── pipeline/              # ingest / debounce / policy-gate / feedback / buffer-queue
│   │   │   ├── adapters/              # base / simulator / feishu-ws / bridge-gateway
│   │   │   └── routes/                # REST API + SSE 事件流 + WS Bridge 端点
│   │   └── test/                      # ≥20 条硬闸、防抖、注入、Pi 工具循环回归测试
│   └── web/                           # Next.js (React + TypeScript + Tailwind) 工作台
│       └── src/
│           ├── app/                   # Inbox / Queue / Contacts / Memories / Channels / Settings
│           ├── components/            # 审批卡片、AI 润色栏、引用溯源抽屉、全局熔断开关
│           └── lib/                   # 类型安全 API 客户端 + SSE 实时订阅
└── bridges/                           # 可选外部边缘桥接器（与核心解耦）
    └── wecom-local-bridge/            # Phase 1：本机 macOS wecom-bridge 轻量对接脚本
```
