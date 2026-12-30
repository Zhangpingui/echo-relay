# 02 · 数据模型（`node:sqlite`）、Pi 只读工具契约与 Bridge 协议

> **存储策略**：默认单文件 SQLite（`data/agent_relay.db`），直接采用 **Node 24 原生内置 `node:sqlite`（`DatabaseSync`）**，零 C++ 原生编译依赖。启动时强制开启 `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;`。

---

## 1. 初版 SQLite 核心表结构

以下 SQL 用来说明早期设计，安装时由服务端自动建表和迁移。当前结构（包括待拟稿队列 `draft_queue`）见 [database.ts](../apps/server/src/db/database.ts)，读写规则见 [repository.ts](../apps/server/src/db/repository.ts)，实际请求和响应格式见 [共享协议](../packages/shared/src/index.ts)。工作台只显示保存凭据的掩码，数据库文件仍可能含有密钥原文。

```sql
-- 1. 通道实例表：管理模拟器、飞书、企微、外部 Bridge 等通道配置与健康状态
CREATE TABLE IF NOT EXISTS channels (
    id              TEXT PRIMARY KEY,              -- e.g. 'sim-default', 'feishu-main', 'wecom-local'
    platform        TEXT NOT NULL,                 -- 'simulator' | 'feishu' | 'wecom' | 'qq' | 'wechat'
    adapter_type    TEXT NOT NULL,                 -- 'builtin' | 'external_bridge'
    display_name    TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'offline', -- 'online' | 'offline' | 'degraded'
    privacy_domain  TEXT NOT NULL DEFAULT 'personal', -- 'work' | 'personal' (隔离跨域记忆检索)
    llm_profile_id  TEXT NOT NULL DEFAULT 'default',  -- 绑定 pi-ai 模型路由（支持本地 Ollama / 云端）
    default_mode    TEXT NOT NULL DEFAULT 'draft', -- 'auto' | 'draft' | 'observe' | 'mute'
    config_json     TEXT NOT NULL DEFAULT '{}',    -- 通道配置，可含本机保存的凭据
    last_heartbeat  TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);

-- 2. 统一联系人 / 群聊画像与策略表
CREATE TABLE IF NOT EXISTS contacts (
    id                   TEXT PRIMARY KEY,         -- 内部 UUID
    channel_id           TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    external_id          TEXT NOT NULL,            -- 平台侧用户/群唯一标识
    chat_type            TEXT NOT NULL DEFAULT 'direct', -- 'direct' | 'group'
    display_name         TEXT NOT NULL,
    disambiguation_hint  TEXT DEFAULT '',          -- 重名消歧字段（部门/副标题/备注）
    relation_tag         TEXT DEFAULT 'unknown',   -- 'boss' | 'colleague' | 'client' | 'friend' | 'family' | 'unknown'
    reply_mode           TEXT NOT NULL DEFAULT 'draft', -- 'auto' | 'draft' | 'observe' | 'mute'
    tone_preset          TEXT DEFAULT 'natural',   -- 'formal' | 'polite' | 'concise' | 'casual' | 'natural'
    custom_instructions  TEXT DEFAULT '',          -- 针对此人的专属注意事项/禁忌
    auto_whitelist       INTEGER NOT NULL DEFAULT 0, -- 1=允许在命中 L1 时进入缓冲自动发
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    UNIQUE(channel_id, external_id)
);

-- 3. 标准化消息流水表（防抖聚合 + 历史检索源）
CREATE TABLE IF NOT EXISTS messages (
    id               TEXT PRIMARY KEY,             -- 内部 UUID
    channel_id       TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    contact_id       TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    external_msg_id  TEXT NOT NULL,                -- 平台原消息 ID（幂等去重）
    direction        TEXT NOT NULL,                -- 'inbound' | 'outbound'
    sender_name      TEXT NOT NULL,
    msg_type         TEXT NOT NULL DEFAULT 'text', -- 'text' | 'image' | 'voice' | 'file' | 'card' | 'unknown'
    content          TEXT NOT NULL,                -- 正文文本或 OCR/STT 转写结果
    raw_meta_json    TEXT NOT NULL DEFAULT '{}',   -- 引用消息 ID、附件路径、是否 @我 等元数据
    batch_id         TEXT,                         -- 防抖合并批次 ID（同一轮连发共享）
    created_at       TEXT NOT NULL,                -- 平台消息时间（ISO-8601 UTC）
    ingested_at      TEXT NOT NULL,
    UNIQUE(channel_id, external_msg_id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    message_id UNINDEXED,
    contact_id UNINDEXED,
    sender_name,
    content,
    tokenize = 'trigram'
);

-- 4. 待确认 / 缓冲自动发任务队列（人机协同核心表）
CREATE TABLE IF NOT EXISTS pending_actions (
    id                  TEXT PRIMARY KEY,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    contact_id          TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    trigger_batch_id    TEXT NOT NULL,             -- 关联触发本轮推理的消息批次
    trigger_summary     TEXT NOT NULL,             -- 合并后的对方消息摘要
    execution_path      TEXT NOT NULL DEFAULT 'workflow', -- 'workflow' | 'pi_agent_readonly'
    tool_trace_json     TEXT NOT NULL DEFAULT '[]',-- 若走了 Pi Agent，记录调用过的只读工具轨迹
    risk_level          TEXT NOT NULL,             -- 'L1' | 'L2' | 'L3'
    confidence          REAL NOT NULL,             -- 0.0 ~ 1.0
    uncertainty_reason  TEXT DEFAULT '',           -- 不确定原因或红灯拦截原因
    policy_hits_json    TEXT NOT NULL DEFAULT '[]',-- 命中的硬闸规则列表
    citations_json      TEXT NOT NULL DEFAULT '[]',-- 引用的历史消息 ID / 经验库 ID 及摘录
    draft_candidates    TEXT NOT NULL DEFAULT '[]',-- JSON 数组：1~3 版候选回复
    selected_draft      TEXT NOT NULL,             -- 当前选中/编辑中的草稿文本
    status              TEXT NOT NULL DEFAULT 'pending',
                        -- 'pending' | 'buffering' | 'approved' | 'auto_sent' | 'rejected' | 'expired' | 'failed'
    buffer_send_at      TEXT,                      -- L1 绿灯缓冲倒计时结束时间
    final_sent_text     TEXT,                      -- 实际发出的终稿
    external_sent_id    TEXT,                      -- 发送成功后平台返回的消息 ID
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

-- 5. 个人经验规则与长期事实记忆库
CREATE TABLE IF NOT EXISTS memories (
    id               TEXT PRIMARY KEY,
    memory_type      TEXT NOT NULL,                -- 'rule' | 'faq' | 'fact' | 'persona'
    scope            TEXT NOT NULL DEFAULT 'global', -- 'global' | 'domain:work' | 'domain:personal' | 'contact:<id>'
    title            TEXT NOT NULL,
    content          TEXT NOT NULL,
    priority         INTEGER NOT NULL DEFAULT 50,
    embedding_blob   BLOB,                         -- Phase 2：可选 float32 向量
    enabled          INTEGER NOT NULL DEFAULT 1,
    expires_at       TEXT,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    memory_id UNINDEXED,
    title,
    content,
    tokenize = 'trigram'
);

-- 6. 修改即学习：AI 草稿 vs 机主终稿 Diff 反馈表
CREATE TABLE IF NOT EXISTS style_feedback (
    id                  TEXT PRIMARY KEY,
    action_id           TEXT NOT NULL REFERENCES pending_actions(id) ON DELETE CASCADE,
    contact_id          TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    relation_tag        TEXT NOT NULL,
    incoming_text       TEXT NOT NULL,
    ai_original_draft   TEXT NOT NULL,
    human_final_text    TEXT NOT NULL,
    polish_tag          TEXT DEFAULT '',           -- 'polite' | 'concise' | 'formal' | 'decline' | 'custom' | 'manual_edit'
    user_instruction    TEXT DEFAULT '',
    edit_distance_ratio REAL DEFAULT 0.0,
    created_at          TEXT NOT NULL
);

-- 7. 全链路审计与系统设置
CREATE TABLE IF NOT EXISTS audit_logs (
    id           TEXT PRIMARY KEY,
    event_type   TEXT NOT NULL,                    -- 'policy_block' | 'auto_send' | 'human_approve' | 'kill_switch' | 'bridge_error'
    channel_id   TEXT,
    action_id    TEXT,
    detail_json  TEXT NOT NULL,
    created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS system_settings (
    key          TEXT PRIMARY KEY,                 -- 'global_kill_switch' | 'debounce_seconds' | 'l1_buffer_seconds' | 'llm_profiles'
    value_json   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);
```

---

## 2. Pi Agent 受控只读工具集契约（`packages/agent-runtime`）

当复杂消息触发 `@earendil-works/pi-agent-core` 循环时（上限 `maxTurns = 4`），仅暴露以下 5 个**无副作用只读工具**，结果自带隐私域过滤：

| 工具名 | 入参 | 返回与权限边界 |
| :--- | :--- | :--- |
| `get_recent_thread` | `{ contactId, limit <= 20 }` | 返回当前会话最近 N 条消息（自动加不可信文本标记） |
| `search_chat_history` | `{ query, contactId?, limit <= 10 }` | 仅在当前 `privacy_domain` 内执行 FTS5 检索，返回 `message_id` 与原文摘录 |
| `get_contact_profile` | `{ contactId }` | 返回对方关系标签、称呼习惯、语气偏好、专属禁忌 |
| `search_memories` | `{ query, memoryTypes?, limit <= 8 }` | 检索 `global` + 当前 `privacy_domain` + 当前联系人作用域下的规则/FAQ/事实 |
| `search_style_feedback` | `{ relationTag, contactId?, limit <= 5 }` | 检索机主历史上对该联系人或同类关系的改稿样本（Few-shot 风格对齐） |

> **零越权原则**：`pi-agent-core` 实例不持有任何发送器引用、不持有数据库连接写权限、不挂载 `fs`/`child_process`。推理轨迹写入 `pending_actions.tool_trace_json`，供 Web 工作台折叠展示“Agent 查了哪些证据”。

---

## 3. 服务端核心 REST / SSE 接口契约（`apps/server` · `/api/v1`）

| 分组 | 方法与路径 | 说明 |
| :--- | :--- | :--- |
| **实时推送** | `GET /api/v1/events/stream` | SSE 长连接，实时向 Web 工作台推送新消息、待审批卡片、缓冲倒计时与通道心跳 |
| **审批队列** | `GET /api/v1/actions?status=pending,buffering` | 获取待处理队列（支持按渠道、风险档位筛选） |
| **一键润色** | `POST /api/v1/actions/:id/polish` | 入参：`{ preset, instruction?, currentText }`，调用 `pi-ai` 流式/快速润色并保留原始事实引用 |
| **审批放行** | `POST /api/v1/actions/:id/approve` | 确认发出终稿，写入 `style_feedback` Diff，调用对应 Adapter 发出 |
| **取消缓冲** | `POST /api/v1/actions/:id/cancel-buffer` | 在 L1 绿灯 5~10 秒倒计时内紧急撤回为待人工审阅 |
| **拒绝/忽略** | `POST /api/v1/actions/:id/reject` | 标记无需回复或已在原生端手动处理 |
| **联系人策略** | `GET / PATCH /api/v1/contacts/:id` | 修改关系标签、托管模式（`auto/draft/observe/mute`）、白名单与语气预设 |
| **经验库管理** | `GET / POST / PATCH / DELETE /api/v1/memories` | 维护个人 FAQ、规则与时效事实 |
| **通道与熔断** | `GET /api/v1/channels` · `POST /api/v1/system/kill-switch` | 查看所有通道在线状态；一键切换全局熔断开关 |
| **仿真模拟器** | `POST /api/v1/simulator/inject` | Phase 0 核心：单条/批量注入仿真消息（含连发气泡、资金、注入、重名压测） |
| **外部桥接** | `WS /ws/bridge/:channelId` | 标准外部 Bridge 双向 WebSocket 网关（Bearer Token 鉴权） |

---

## 4. 标准外部 Bridge 协议（`Bridge WS Protocol v1`）

> 运行在用户本机的边缘桥接器（如本机 `wecom-bridge` 封装脚本，或社区微信/QQ 桌面桥）实现此协议即可即插即用，类型直接复用 `packages/shared`。

### 4.1 鉴权与握手
- 连接地址：`ws://127.0.0.1:4100/ws/bridge/:channelId`
- Header：`Authorization: Bearer <BRIDGE_TOKEN>`
- 首帧 `bridge.hello`：

```json
{
  "type": "bridge.hello",
  "protocol_version": "1.0",
  "bridge_name": "wecom-local-ax-bridge",
  "platform": "wecom",
  "capabilities": {
    "send_text": true,
    "fetch_history": true,
    "supports_disambiguation": true,
    "max_rate_per_minute": 10
  }
}
```

### 4.2 上行事件（Bridge → Server）

**收到新消息 (`message.received`)**
```json
{
  "type": "message.received",
  "event_id": "evt_20261225_001",
  "external_msg_id": "wc_msg_99812",
  "chat_type": "direct",
  "contact": {
    "external_id": "wecom_zhangsan_rd",
    "display_name": "张三",
    "disambiguation_hint": "研发部-算法组"
  },
  "sender_name": "张三",
  "msg_type": "text",
  "content": "明早 10 点评审材料发我一份？",
  "timestamp": "2026-12-25T01:25:00Z",
  "meta": { "mentioned_me": false, "is_unread_preserved": true }
}
```

**发送回执 (`delivery.receipt`)**
```json
{
  "type": "delivery.receipt",
  "command_id": "cmd_1029",
  "idempotency_key": "act_88412",
  "ok": true,
  "external_sent_id": "wc_sent_4421",
  "error_code": null,
  "error_message": null
}
```

### 4.3 下行指令（Server → Bridge）

**安全发送指令 (`message.send`)** — 强制携带幂等键与重名二因子校验字段：
```json
{
  "type": "message.send",
  "command_id": "cmd_1029",
  "idempotency_key": "act_88412",
  "target": {
    "external_id": "wecom_zhangsan_rd",
    "display_name": "张三",
    "disambiguation_hint": "研发部-算法组"
  },
  "text": "收到，我马上发你链接。",
  "mode": "human_approved"
}
```
> **安全要求**：若 Bridge 端发现多个重名会话且无法匹配 `disambiguation_hint`，必须拒绝发送并返回 `ok: false, error_code: "AMBIGUOUS_TARGET"`，由 Web 平台立即降级告警。
