# Phase 1 · 测试与验收规范文档（TEST-SPEC）

- **文档版本**：v0.1（对应 `phase-1/PRD.md` v0.1）

## 可执行测试用例矩阵（`TC-101` ~ `TC-110`）

| 用例编号 | 对应需求 | 场景与输入 | 机械断言 |
| :--- | :--- | :--- | :--- |
| **TC-101** | `FR-10.1`, `SEC-11` | 无 Token 或错误 Token 连接 `WS /ws/bridge/wecom-local` | 连接被拒绝（401 / WS close 1008），通道保持 `offline` |
| **TC-102** | `FR-10.1` | 携带合法 `BRIDGE_TOKEN` 连接并发送 `bridge.hello` | 收到 `server.ack(ok=true)`；`channels.status` 变为 `online` 并触发 SSE `channel.updated` |
| **TC-103** | `FR-10.2` | 通过 Bridge WS 发送 `message.received` 帧 | 服务端完成入库、防抖、推理、硬闸，生成 `pending_actions` 并通过 SSE 推给前端 |
| **TC-104** | `FR-10.3` | 机主审批 `pending_actions` 后，服务端向在线 Bridge 下发 `message.send`，Bridge 回发 `delivery.receipt(ok=true)` | 动作状态更新为 `approved`、`external_sent_id` 回填、`messages` 写入 `outbound`、`style_feedback` 落盘 |
| **TC-105** | `FR-10.4` | Bridge 回发 `delivery.receipt(ok=false, error_code="AMBIGUOUS_TARGET")` | 动作标记为 `failed`，`audit_logs` 记录重名告警，绝不静默重试 |
| **TC-106** | `FR-10.5` | Bridge 主动断开 WS 连接 | 通道状态自动切回 `offline`，同实例的 `simulator` 通道收发不受影响 |
| **TC-107** | `FR-11.2`, `FR-11.3` | `wecom-local-bridge` 执行器收到两条相同 `idempotency_key` 的 `message.send`；以及收到无消歧提示的重名目标 | 重复键只发 1 次；重名无消歧返回 `AMBIGUOUS_TARGET` 不发信 |
| **TC-108** | `FR-12.1`, `SEC-13` | 飞书适配器解析真实格式 `im.message.receive_v1` 事件（文本/群@/机器人自身回声） | 文本与群@正确归一化；机器人自身回声事件直接丢弃不触发推理 |
| **TC-109** | `FR-12.2` | 传入 L2 与 L3 `PendingAction` 生成飞书审批卡片 JSON | 卡片包含风险色标、原消息、历史引用与可回调的 `approve/polish/reject` 按钮载荷 |
| **TC-110** | `FR-12.3` | 向 `POST /api/v1/adapters/feishu/card-action` 投递审批通过与润色回调 | 成功驱动对应动作状态流转（批准发信或返回润色后新草稿卡片） |
