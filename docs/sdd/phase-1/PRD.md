# Phase 1 · 产品需求文档（PRD）：真实合规通道（飞书 + 企业微信外挂桥）

- **文档版本**：v0.1
- **前置门禁**：Phase 0（`TC-001` ~ `TC-028`）全绿验收通过。
- **阶段目标**：在不修改核心策略硬闸的前提下，以插件化方式接入两大零封号风险的工作通道——**① 飞书官方长连接（兼手机端交互审批卡片）** 与 **② 标准 Bridge WS 网关 + 本机 `wecom-bridge` 外挂桥**，默认以 **100% 影子/草稿确认模式** 安全跑通真实收发闭环。

---

## 1. 功能需求规格

### FR-10 · 通用外部 Bridge WS 网关（`WS /ws/bridge/:channelId`）
- **FR-10.1 鉴权与握手**：验证 `Authorization: Bearer <BRIDGE_TOKEN>`（无效令牌直接关闭 4001/1008）；收到 `bridge.hello` 后将对应 `channels` 标记为 `online`、记录 `capabilities` 与心跳时间，并通过 SSE 通知前端。
- **FR-10.2 上行事件接入**：收到 `message.received` 帧后校验 Zod Schema，自动复用 Phase 0 的 `Ingest → Debounce → PolicyGate → PendingAction` 全链路，并回发 `server.ack`。
- **FR-10.3 安全下发与幂等回执**：人工审批或白名单放行时，通过 WS 向 Bridge 发送 `message.send` 帧（强制携带 `command_id`、`idempotency_key` 与 `target.disambiguation_hint`），等待 `delivery.receipt`。
- **FR-10.4 重名拦截联动**：若 Bridge 返回 `ok: false, error_code: "AMBIGUOUS_TARGET"`，服务端立即将该动作标记为 `failed`、写入 `audit_logs`、并通过 SSE 推送告警，绝不重试盲发。
- **FR-10.5 断连降级**：Bridge WS 断开后自动把通道置为 `offline`，其他通道（如飞书、模拟器）完全不受影响。

### FR-11 · 本机企微外挂桥（`bridges/wecom-local-bridge`）
- **FR-11.1 零侵入增量同步**：读取本机 `wecom-bridge` 的 SQLite 归档库（`~/.local/share/wecom-bridge/archive/archive.db` 只读模式）或通过可注入数据源增量拉取新消息，转换为标准 `message.received` 推送至 `apps/server`。
- **FR-11.2 安全发送与重名校验**：收到 `message.send` 指令后，先校验目标是否存在重名冲突（未传有效 `disambiguation_hint` 时直接返回 `AMBIGUOUS_TARGET`）；默认支持 `dry-run`（或草稿模式）与真实 CLI 桥接模式，绝不破库、绝不修改企微进程。
- **FR-11.3 幂等防重发**：内存/本地持久化记录已执行的 `idempotency_key`，同一 `idempotency_key` 绝不重复发送两次。

### FR-12 · 飞书官方适配器与交互审批卡片（`apps/server/src/adapters/feishu-ws.ts`）
- **FR-12.1 标准化消息入站**：将飞书事件结构解析为统一入站消息（支持单聊/群聊、自动识别是否 `@机器人`、过滤机器人自身发出消息防止死循环）。
- **FR-12.2 手机端交互审批卡片**：生成标准飞书 Card JSON（展示原消息、风险标签 L2/L3、历史引用摘要、推荐草稿，以及「确认发送」「更委婉重拟」「忽略」动作按钮）。
- **FR-12.3 卡片回调闭环**：提供 `POST /api/v1/adapters/feishu/card-action` 回调端点，验签/解析卡片点击后直接触发对应 `approve` / `polish` / `reject` 动作，并返回更新后的卡片状态。
- **FR-12.4 优雅降级**：未配置 `FEISHU_APP_ID/SECRET` 时自动保持 `offline` 待配置状态，不阻塞本地自托管启动。

---

## 2. 安全与验收红线
- **SEC-11**：未授权或错误 Token 的 Bridge WS 连接必须 100% 拒绝。
- **SEC-12**：企微桥与飞书适配器均默认 `default_mode = 'draft'`（影子人工确认），绝不默认开启全自动发送。
- **SEC-13**：飞书机器人自身发出的消息事件必须被过滤，严禁“自己回复自己”死循环。
