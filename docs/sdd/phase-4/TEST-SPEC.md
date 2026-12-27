# Phase 4 · 测试与验收规范文档（TEST-SPEC）

- **文档版本**：v0.1（对应 `phase-4/PRD.md` v0.1）

## 可执行测试用例矩阵（`TC-401` ~ `TC-410`）

| 用例编号 | 对应需求 | 场景与输入 | 机械断言 |
| :--- | :--- | :--- | :--- |
| **TC-401** | `FR-40.1`, `FR-40.3` | `groupReplyPolicy='mention_or_keyword'` 下，群聊收到普通闲聊（“中午吃啥”）且无 `@我`、无触发词、近期无我发言 | 消息成功入库 `messages` 与检索库，但 `pending_actions` 新增数为 0，`skippedReason === 'group_chatter_archived'` |
| **TC-402** | `FR-40.1` | 同一群聊收到 `meta.mentionedMe = true` 或正文含 `@本人`（在 `ownerAliases` 中）或含关键词 `帮我看下` | 正常触发推理并生成 `pending_actions` |
| **TC-403** | `FR-40.2` | 机主 2 分钟前刚在该群发过一条 `outbound` 消息，群友接着问“那明天几点对齐呢？”（无 `@` 也无预设词） | 识别为近期对话追问，触发推理生成 `pending_actions` |
| **TC-404** | `FR-41.1`, `FR-41.2` | 联系人有 1 条 `buffering` L1 任务和 1 条 `pending` L2 任务；收到该联系人的原生 `outbound` 回复（经 `/api/v1/messages/outbound-sync` 或 Bridge `direction='outbound'`） | L1 倒计时立即取消且 0 自动外发；2 条任务均变为 `status='resolved_by_owner'`，SSE 推送 `action.updated`，审计记录 `resolved_by_owner_native_reply` |
| **TC-405** | `FR-41.3` | 接 TC-404，检查 `style_feedback` 表 | 自动生成 `polishTag === 'native_human_reply'` 的学习样本，准确记录 `aiOriginalDraft` 与机主原生回复文本 |
| **TC-406** | `FR-42.1` | 开启 `l1OnlyWhenAway=true` 且设为 `presenceMode='active'`（或设为 `presenceMode='focus'`）；白名单联系人发高置信 FAQ | 硬闸命中 `PRESENCE_MODE_HOLD`，降级为 `L2 pending`，不自动外发；切回 `away` 后恢复 L1 缓冲 |
| **TC-407** | `FR-42.2` | 开启 `quietHoursEnabled=true`（`22:30` ~ `08:30`），在 `23:15` 与 `02:00`（跨午夜）判定时白名单发高置信 FAQ | 硬闸命中 `QUIET_HOURS_HOLD`，降级为 `L2 pending`；在 `10:00` 正常放行 L1 |
| **TC-408** | `FR-43.1`, `FR-43.2` | 同一会话含多条噪音（“好的”“收到”“嗯嗯”“OK”）与一对 2 分钟内的真实问答（问“部署端口多少”→答“4100 端口”）；检索“部署” | 噪音消息不出现在 `searchChatHistory` 结果中；命中结果携带相邻问答上下文片段 |
| **TC-409** | `FR-43.3` | 调用 `POST /api/v1/settings/test-llm` 测试 `mock` profile 与模拟 `openai_compatible`（正常 200 与异常 401） | `mock` 与正常 200 返回 `{ ok: true, latencyMs >= 0 }`；401 返回 `{ ok: false, error }` 且绝不崩溃 |
| **TC-410** | `FR-41.1` | `wecom-local-bridge` 轮询含 `direction='in'` 与 `direction='out'` 的真实格式 `archive.db` | 入站映射为 `direction='inbound'`，出站映射为 `direction='outbound'` 且广播号仍被过滤 |
