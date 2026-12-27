# Phase 4 · 产品需求文档（PRD）：日常实战加固（群聊防插嘴、原生回复消待办、在线模式与真实 RAG 降噪）

- **文档版本**：v0.1
- **前置门禁**：Phase 0–3（74 项自动化测试 + 真实通道与代回标识）全部通过。
- **阶段目标**：解决真实职场 IM 7 天日常实战中最致命的 4 个体验卡点——① 群聊乱插嘴；② 机主已在企微/飞书原生回复但工作台还挂过期待办；③ 在工位/深夜不希望自动代回；④ 真实历史库中大量“收到/好的/表情”噪音污染 RAG 检索，同时补齐真实 LLM 一键连通性测试。

---

## 1. 功能需求规格

### FR-40 · 群聊防插嘴与话题归属（Group Chat Triaging）
- **FR-40.1 群聊触发策略**：新增 `groupReplyPolicy`（`mention_only` | `mention_or_keyword` | `all`，默认 `mention_or_keyword`）、`ownerAliases: string[]`（支持匹配正文中的 `@别名` 或直接点名）与 `groupTriggerKeywords: string[]`（如 `帮我看下`、`进度如何`、`链接发`、`确认一下`）。
- **FR-40.2 上下文追问识别**：若机主在最近 5 分钟内刚在该群发言，且新群消息为疑问/追问句（含 `?`/`？`/`吗`/`呢`/`什么时候`/`怎么`），视为直接追问，允许生成草稿。
- **FR-40.3 静默归档不打扰**：不满足触发条件的群聊消息**正常落盘进 `messages` + FTS5 + 向量库**用于未来记忆检索，但**绝不创建 `pending_actions`**，返回 `skippedReason: "group_chatter_archived"`。

### FR-41 · 原生端已手动回复 → 自动消待办 + 被动学习（Native Outbound Auto-Resolve）
- **FR-41.1 原生外发同步入口**：支持 Bridge `message.received` 携带 `direction: "outbound"`，以及 `POST /api/v1/messages/outbound-sync` 接口；`wecom-local-bridge` 增量轮询同步 `direction IN ('in', 'out')`。
- **FR-41.2 自动消除待办与缓冲**：收到同一联系人的原生 `outbound` 消息时，立即取消其所有 `buffering` 倒计时，并将所有未处理的 `pending` / `buffering` 动作置为 `status = 'resolved_by_owner'`，记录 `finalSentText` 与审计事件 `resolved_by_owner_native_reply`，通过 SSE 实时消除前端待办红点。
- **FR-41.3 被动风格学习回流**：对被原生回复自动消解的动作，自动将 `AI原稿 → 机主在原生端亲手发出的回复` 写入 `style_feedback`（`polishTag = 'native_human_reply'`），实现零额外操作持续学习机主真实口吻。

### FR-42 · 在线状态（办公 / 离开托管 / 专注）与静默时段（Presence & Quiet Hours）
- **FR-42.1 三态切换**：新增 `presenceMode`（`active` 办公在位 / `away` 离开托管 / `focus` 专注免打扰，默认 `away`）与 `l1OnlyWhenAway: boolean`（开启后，处于 `active` 办公态时白名单自动直发全部降级为 L2 待确认，`PRESENCE_MODE_HOLD`）；处于 `focus` 态时无论如何都不触发 L1 自动发，静默沉淀草稿。
- **FR-42.2 夜间静默时段**：新增 `quietHoursEnabled`、`quietHoursStart`（默认 `"22:30"`）、`quietHoursEnd`（默认 `"08:30"`），命中静默时段时确定性硬闸阻断 L1 自动发（`QUIET_HOURS_HOLD`），降级为 L2 待次日人工确认（支持跨午夜区间判定）。
- **FR-42.3 侧栏一键切换**：在 Codex 左侧边栏底部提供极简三态切换条（`办公` · `离开` · `专注`），即时生效并持久化。

### FR-43 · 真实历史噪音清洗、片段上下文扩展与真实 LLM 一键测通
- **FR-43.1 低信息量噪音过滤**：历史检索（`searchChatHistory`）自动跳过纯确认/语气词噪音消息（如 `好的`、`收到`、`嗯嗯`、`ok`、`1`、`👍`、`[表情]`、`谢谢`、`辛苦`），避免稀释真实记忆与引用质量（原始聊天流仍完整展示）。
- **FR-43.2 片段上下文聚合**：历史检索命中单条消息时，自动拼接同一会话 15 分钟内相邻问答上下文（episode excerpt），防止引用断章取义。
- **FR-43.3 真实 LLM 连通性探针**：提供 `POST /api/v1/settings/test-llm`（入参 `profileId` 或临时配置），走真实 `model-router` 发起最小单轮探针，返回实测 `ok`、耗时 `latencyMs`、模型回显或精准错误信息；前端在每个 LLM 路由卡片提供「测试连通」按钮。
